// The embedded Opus module runs in both the document and a web worker.
// Webpack would otherwise inline a file URL from the build machine.
module.exports = function opusUrl(source) {
    return source.replaceAll("import.meta.url", "globalThis.location.href")
}
