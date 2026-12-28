use std::{future::pending, time::Duration};

use actix_web::web::Data;
use tokio::time::{Instant, MissedTickBehavior, interval_at};

use crate::app::{
    App,
    auth::{SessionToken, UserAuth},
    user::UserId,
};

/// Only a Moonlight cookie or bearer token has a server-side session to revoke.
pub(super) struct StreamSession(Option<(Data<App>, SessionToken, UserId)>);

impl StreamSession {
    pub(super) fn new(app: Data<App>, auth: UserAuth, owner: UserId) -> Self {
        Self(match auth {
            UserAuth::Session(token) => Some((app, token, owner)),
            _ => None,
        })
    }

    pub(super) async fn valid(&self) -> bool {
        let Some((app, token, owner)) = &self.0 else {
            return true;
        };
        app.user_by_session(*token)
            .await
            .is_ok_and(|user| user.id() == *owner)
    }

    pub(super) async fn revoked(self) {
        self.watch(Duration::from_secs(10)).await
    }

    // Race this once against the entire relay, never restart the timer per packet.
    async fn watch(self, period: Duration) {
        if self.0.is_none() {
            return pending().await;
        }
        let mut checks = interval_at(Instant::now() + period, period);
        checks.set_missed_tick_behavior(MissedTickBehavior::Skip);
        // Check once before forwarding, including after slow stream setup.
        while self.valid().await {
            checks.tick().await;
        }
    }
}

#[cfg(test)]
mod tests {
    use std::pin::pin;

    use actix_web::{FromRequest, cookie_0_18::Cookie, test::TestRequest};
    use tokio::{select, task::yield_now, time::timeout};

    use super::*;
    use crate::app::{
        AppError,
        storage::json::session_tests::{memory_app, user},
    };

    #[actix_web::test]
    async fn logout_stops_only_the_session_that_started_the_stream() -> Result<(), AppError> {
        let (app, _writes) = memory_app();
        let app = Data::new(app);
        let owner = user(&app, "viewer", app.default_role().await?.id()).await?;
        let cookie = owner.new_session(Duration::from_secs(60)).await?;
        let bearer = owner.new_session(Duration::from_secs(60)).await?;
        let mut bytes = [0; _];
        let request = TestRequest::default()
            .app_data(app.clone())
            .cookie_0_18(Cookie::new(
                "mlSession",
                cookie.encode(&mut bytes).to_owned(),
            ))
            .to_http_request();
        let cookie_session =
            StreamSession::new(app.clone(), UserAuth::extract(&request).await?, owner.id());
        let request = TestRequest::default()
            .app_data(app.clone())
            .insert_header((
                "Authorization",
                format!("Bearer {}", bearer.encode(&mut bytes)),
            ))
            .to_http_request();
        let bearer_session =
            StreamSession::new(app.clone(), UserAuth::extract(&request).await?, owner.id());
        assert!(cookie_session.valid().await);
        assert!(bearer_session.valid().await);

        // Start the monitor while the cookie is valid. Simulate continuous relay activity.
        let mut monitor = pin!(cookie_session.watch(Duration::from_millis(5)));
        assert!(
            timeout(Duration::from_millis(10), &mut monitor)
                .await
                .is_err()
        );
        app.delete_session(cookie).await?;
        timeout(Duration::from_secs(1), async {
            loop {
                select! {
                    biased;
                    _ = &mut monitor => break,
                    _ = yield_now() => {}
                }
            }
        })
        .await
        .expect("active traffic must not delay logout");
        assert!(bearer_session.valid().await);
        app.delete_session(bearer).await?;
        assert!(!bearer_session.valid().await);
        Ok(())
    }

    #[actix_web::test]
    async fn expired_or_different_owner_fails_at_first_check() -> Result<(), AppError> {
        let (app, _writes) = memory_app();
        let app = Data::new(app);
        let owner = user(&app, "viewer", app.default_role().await?.id()).await?;
        let other = user(&app, "other", app.default_role().await?.id()).await?;
        let expired = owner.new_session(Duration::ZERO).await?;
        let valid = other.new_session(Duration::from_secs(60)).await?;
        for token in [expired, valid] {
            let session = StreamSession::new(app.clone(), UserAuth::Session(token), owner.id());
            timeout(Duration::from_secs(1), session.revoked())
                .await
                .expect("an invalid session must be rejected immediately");
        }
        Ok(())
    }

    #[actix_web::test]
    async fn non_session_auth_has_no_session_monitor() {
        let (app, _writes) = memory_app();
        let app = Data::new(app);
        for auth in [
            UserAuth::None,
            UserAuth::ForwardedHeaders {
                username: "viewer".into(),
            },
        ] {
            let session = StreamSession::new(app.clone(), auth, UserId(1));
            assert!(session.valid().await);
            assert!(
                timeout(Duration::from_millis(5), session.revoked())
                    .await
                    .is_err()
            );
        }
    }
}
