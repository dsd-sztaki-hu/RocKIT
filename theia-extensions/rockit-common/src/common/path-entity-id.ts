// Encode a crate-relative filesystem path without changing its directory structure
// or encoding valid percent escapes a second time.
export function encodePathEntityId(path: string): string {
  return path.split('/').map((segment) =>
    (segment.match(/%[0-9a-fA-F]{2}|[^%]+|%/g) ?? [])
      .map((part) => /^%[0-9a-fA-F]{2}$/.test(part)
        ? part
        : encodeURIComponent(part).replace(/[!'()*]/g, (character) =>
          `%${character.charCodeAt(0).toString(16).toUpperCase()}`))
      .join(''),
  ).join('/')
}
