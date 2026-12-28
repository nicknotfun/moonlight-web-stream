use super::*;
use crate::app::{
    App, AppInner,
    auth::UserAuth,
    user::{Admin, AuthenticatedUser},
};

const LIFETIME: Duration = Duration::from_secs(3600);

// Keep the real user and session logic, without a database file or a timer.
pub(crate) fn memory_app() -> (App, Receiver<()>) {
    let (store_sender, writes) = mpsc::channel(1);
    let storage = JsonStorage {
        file: PathBuf::new(),
        store_sender,
        session_expiration_checker: spawn(async {}),
        users: Default::default(),
        hosts: Default::default(),
        roles: Default::default(),
        sessions: Default::default(),
        default_role_id: Default::default(),
        default_user_id: Default::default(),
    };
    let app = App {
        inner: Arc::new(AppInner {
            config: Default::default(),
            storage: Arc::new(storage),
            app_image_cache: Default::default(),
            streams: Default::default(),
        }),
    };
    (app, writes)
}

fn legacy_password(password: &str) -> StoragePassword {
    let mut stored = StoragePassword {
        salt: [1; 16],
        hash: [0; 32],
        iterations: 1,
    };
    pbkdf2::pbkdf2_hmac::<pbkdf2::sha2::Sha256>(
        password.as_bytes(),
        &stored.salt,
        stored.iterations,
        &mut stored.hash,
    );
    stored
}

pub(crate) async fn user(
    app: &App,
    name: &str,
    role_id: RoleId,
) -> Result<AuthenticatedUser, AppError> {
    app.add_user_no_auth(StorageUserAdd {
        name: name.into(),
        password: Some(legacy_password("test")),
        role_id,
        client_unique_id: name.into(),
    })
    .await
}

async fn admin(app: &App) -> Result<Admin, AppError> {
    user(app, "admin", app.admin_role().await?.id())
        .await?
        .into_admin()
        .await
}

async fn login(app: &App, password: &str) -> Result<AuthenticatedUser, AppError> {
    app.user_by_auth(UserAuth::UserPassword {
        username: "target".into(),
        password: password.into(),
    })
    .await
}

async fn revoked(app: &App, token: SessionToken) {
    assert!(matches!(
        app.user_by_session(token).await,
        Err(AppError::SessionTokenNotFound)
    ));
}

#[actix_web::test]
async fn password_changes_revoke_only_the_targets_sessions() -> Result<(), AppError> {
    let (app, _writes) = memory_app();
    let admin = admin(&app).await?;
    let mut target = user(&app, "target", app.default_role().await?.id()).await?;
    let other = admin.new_session(LIFETIME).await?;
    let first = target.new_session(LIFETIME).await?;
    let second = target.new_session(LIFETIME).await?;
    target.set_password(legacy_password("changed")).await?;
    revoked(&app, first).await;
    revoked(&app, second).await;

    let fresh = login(&app, "changed").await?.new_session(LIFETIME).await?;
    target
        .modify(
            &admin,
            StorageUserModify {
                password: Some(Some(legacy_password("reset"))),
                ..Default::default()
            },
        )
        .await?;
    revoked(&app, fresh).await;
    assert_eq!(app.user_by_session(other).await?.id(), admin.id());
    Ok(())
}

#[actix_web::test]
async fn automatic_rehash_preserves_existing_sessions() -> Result<(), AppError> {
    let (app, _writes) = memory_app();
    let target = user(&app, "target", app.default_role().await?.id()).await?;
    let token = target.new_session(LIFETIME).await?;
    let upgraded = login(&app, "test").await?;
    let fresh = upgraded.new_session(LIFETIME).await?;
    let stored = app.inner.storage.get_user(target.id()).await?;
    assert!(!stored.password.expect("stored password").needs_rehash());
    assert_eq!(app.user_by_session(token).await?.id(), target.id());
    assert_eq!(app.user_by_session(fresh).await?.id(), target.id());
    Ok(())
}

#[actix_web::test]
async fn stale_logins_cannot_issue_sessions_after_a_password_reset() -> Result<(), AppError> {
    let (app, _writes) = memory_app();
    let mut target = user(&app, "target", app.default_role().await?.id()).await?;
    let upgraded = login(&app, "test").await?;
    let ordinary = login(&app, "test").await?;
    target.set_password(legacy_password("reset")).await?;

    // Refresh the cache on the login that rehashed. Neither login may issue a token.
    for mut pending in [upgraded, ordinary] {
        pending.role_id().await?;
        assert!(matches!(
            pending.new_session(LIFETIME).await,
            Err(AppError::CredentialsWrong)
        ));
    }
    Ok(())
}

#[actix_web::test]
async fn stale_login_cannot_inherit_a_reassigned_role() -> Result<(), AppError> {
    let (app, _writes) = memory_app();
    let admin = admin(&app).await?;
    let mut target = user(&app, "target", app.default_role().await?.id()).await?;
    let pending = login(&app, "test").await?;
    target
        .modify(
            &admin,
            StorageUserModify {
                role_id: Some(app.admin_role().await?.id()),
                ..Default::default()
            },
        )
        .await?;
    assert!(matches!(
        pending.new_session(LIFETIME).await,
        Err(AppError::CredentialsWrong)
    ));
    Ok(())
}

#[actix_web::test]
async fn a_cached_session_user_cannot_issue_a_new_login() -> Result<(), AppError> {
    let (app, _writes) = memory_app();
    let target = user(&app, "target", app.default_role().await?.id()).await?;
    let token = target.new_session(LIFETIME).await?;
    let mut session_user = app.user_by_session(token).await?;
    session_user.role_id().await?;
    assert!(matches!(
        session_user.new_session(LIFETIME).await,
        Err(AppError::Unauthorized)
    ));
    Ok(())
}

#[actix_web::test]
async fn stale_rehash_cannot_overwrite_a_password_reset() -> Result<(), AppError> {
    let (app, _writes) = memory_app();
    let mut target = user(&app, "target", app.default_role().await?.id()).await?;
    let previous = app.inner.storage.get_user(target.id()).await?;
    target.set_password(legacy_password("reset")).await?;
    let fresh = login(&app, "reset").await?;
    let token = fresh.new_session(LIFETIME).await?;
    let stale = StorageUserModify {
        rehash_from: Some(Arc::new(previous)),
        password: Some(Some(legacy_password("test"))),
        ..Default::default()
    };
    assert!(matches!(
        app.inner.storage.modify_user(target.id(), stale).await,
        Err(AppError::CredentialsWrong)
    ));
    fresh.new_session(LIFETIME).await?;
    assert_eq!(app.user_by_session(token).await?.id(), target.id());
    Ok(())
}

#[actix_web::test]
async fn only_actual_reassignment_revokes_sessions() -> Result<(), AppError> {
    let (app, _writes) = memory_app();
    let admin = admin(&app).await?;
    let ordinary = app.default_role().await?.id();
    let mut target = user(&app, "target", ordinary).await?;
    let peer = user(&app, "peer", ordinary).await?;
    let token = target.new_session(LIFETIME).await?;
    let other = peer.new_session(LIFETIME).await?;
    target
        .modify(
            &admin,
            StorageUserModify {
                role_id: Some(ordinary),
                client_unique_id: Some("updated".into()),
                ..Default::default()
            },
        )
        .await?;
    assert_eq!(app.user_by_session(token).await?.id(), target.id());
    let after_metadata_change = target.new_session(LIFETIME).await?;
    target
        .modify(
            &admin,
            StorageUserModify {
                role_id: Some(app.admin_role().await?.id()),
                ..Default::default()
            },
        )
        .await?;
    revoked(&app, token).await;
    revoked(&app, after_metadata_change).await;
    assert_eq!(app.user_by_session(other).await?.id(), peer.id());
    Ok(())
}

#[actix_web::test]
async fn user_and_role_deletion_revoke_all_affected_sessions() -> Result<(), AppError> {
    let (app, _writes) = memory_app();
    let admin = admin(&app).await?;
    let role = app.default_role().await?;
    let target = user(&app, "target", role.id()).await?;
    let peer = user(&app, "peer", role.id()).await?;
    let other = admin.new_session(LIFETIME).await?;
    let token = target.new_session(LIFETIME).await?;
    let peer_token = peer.new_session(LIFETIME).await?;
    app.user_by_id(target.id()).await?.delete(&admin).await?;
    revoked(&app, token).await;
    assert!(matches!(
        target.new_session(LIFETIME).await,
        Err(AppError::UserNotFound)
    ));
    assert_eq!(app.user_by_session(peer_token).await?.id(), peer.id());
    role.delete(&admin).await?;
    revoked(&app, peer_token).await;
    assert_eq!(app.user_by_session(other).await?.id(), admin.id());
    Ok(())
}
