import type { DiscoverySource } from './doctor.ts';
import type { FoundLink } from './doctor-links.ts';
import { isRecord } from './json-object.ts';

export interface AdvertisedRemote {
  url: string;
  source: DiscoverySource;
  supportedProtocolVersions?: unknown;
  transport?: string;
}

const HOSTED_REMOTE_LIMIT = 8;

// Keep valid candidates seen before a malformed URL. The caller reports the
// error against the card that contained it and can still check prior entries.
export function appendRemotes(
  remotes: AdvertisedRemote[],
  document: unknown,
  base: string,
  source: DiscoverySource,
  hosted: boolean,
): void {
  if (!isRecord(document)) return;
  if (Array.isArray(document.remotes)) {
    const entries = hosted ? document.remotes.slice(0, HOSTED_REMOTE_LIMIT) : document.remotes;
    for (const remote of entries) {
      if (!isRecord(remote) || typeof remote.url !== 'string') continue;
      const transport =
        typeof remote.transport === 'string'
          ? remote.transport
          : ((isRecord(remote.transport) ? remote.transport.type : undefined) ?? remote.type);
      remotes.push({
        url: new URL(remote.url, base).href,
        source,
        supportedProtocolVersions: remote.supportedProtocolVersions,
        ...(transport ? { transport: String(transport) } : {}),
      });
    }
    if (hosted && entries.length >= HOSTED_REMOTE_LIMIT) return;
  }

  // Earlier tool cards use a single transport instead of remotes.
  const { transport } = document;
  if (isRecord(transport) && typeof transport.url === 'string') {
    remotes.push({
      url: new URL(transport.url, base).href,
      source,
      supportedProtocolVersions: document.supportedProtocolVersions,
      ...(transport.type ? { transport: String(transport.type) } : {}),
    });
  }
}

export interface EndpointCandidates {
  pageUrl: URL;
  link?: FoundLink;
  externalEndpoint?: string;
  remotes: AdvertisedRemote[];
  origin: string;
  allowCrossOrigin: boolean;
}

export function selectEndpoint(candidates: EndpointCandidates) {
  const { pageUrl, link, externalEndpoint, remotes, origin, allowCrossOrigin } = candidates;
  const wanted = link && new URL(link.href, pageUrl).href;
  const local: AdvertisedRemote[] = [];
  const offOrigin: AdvertisedRemote[] = [];
  for (const remote of remotes) {
    const sameOrigin = URL.canParse(remote.url) && new URL(remote.url).origin === origin;
    if (sameOrigin) local.push(remote);
    else offOrigin.push(remote);
  }

  // Prefer a local card, even if a different remote matches the homepage link.
  // Keep a blocked advertisement as evidence without sending an RPC to it.
  const eligible = local.length || !allowCrossOrigin ? local : offOrigin;
  const cardBlocked = remotes.length > 0 && !eligible.length;
  const blocked = cardBlocked || (!wanted && !remotes.length && Boolean(externalEndpoint));
  const selected = eligible.find((remote) => remote.url === wanted) ?? eligible[0];
  const advertised = cardBlocked ? offOrigin[0] : selected;
  const endpoint = selected?.url ?? wanted;
  const target = advertised?.url ?? endpoint ?? externalEndpoint;
  const source = selected?.source ?? link?.source;
  return { selected, advertised, endpoint, source, target, blocked, cardBlocked, offOrigin };
}
