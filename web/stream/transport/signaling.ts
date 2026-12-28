// Session updates carry ICE and may carry bearer credentials. Restrict them to
// the single resource created under this API origin and configured path prefix.
export function streamLocation(offerUrl: string, location: string | null): string {
    if (!location) throw new Error("Missing stream location")
    const endpoint = new URL(offerUrl)
    const resource = new URL(location, endpoint)
    const prefix = endpoint.pathname + "/"
    if (resource.origin !== endpoint.origin || resource.username || resource.password ||
        resource.search || resource.hash || !resource.pathname.startsWith(prefix) ||
        !/^[0-9]+$/.test(resource.pathname.slice(prefix.length))) {
        throw new Error("Unexpected stream location")
    }
    return resource.href
}
