/** Versioned RO-Crate specification links are not metadata profile links. */
export function isRoCrateSpecificationUrl(url: string): boolean {
  return /^https:\/\/w3id\.org\/ro\/crate\/1\.[123]\/?$/.test(url)
}
