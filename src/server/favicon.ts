import { nativeVerify } from '#/server/verification/native'

export interface FetchedIcon {
  bytes: Uint8Array
  contentType: string
  source: string
}

/** Delegates to the same DNS-pinned verifier, never fetches an arbitrary unpinned URL. */
export async function findFavicon(website: string, f: typeof fetch = fetch): Promise<FetchedIcon | null> {
  const result = await nativeVerify({ kind: 'website', value: website }, { fetchImpl: f })
  const match = /^data:(image\/(?:png|x-icon|jpeg|gif|webp));base64,([a-zA-Z0-9+/=]+)$/.exec(result.faviconUrl ?? '')
  if (result.status !== 'verified' || !match) return null
  const bytes = new Uint8Array(Buffer.from(match[2], 'base64'))
  if (bytes.length > 16 * 1024) return null
  return { bytes, contentType: match[1], source: 'verified-public-website' }
}
