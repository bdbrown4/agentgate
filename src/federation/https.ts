// Federation and Doctor use the same public socket policy. Federation never follows redirects.
import { publicHttpsRequest } from '../public-https.ts';
export { PublicDestinationError as FederationDestinationError } from '../public-https.ts';

export function publicFederationRequest(target: URL, init: RequestInit & { headers: Headers; signal: AbortSignal }): Promise<Response> {
  return publicHttpsRequest(target, { ...init, redirect: 'error' });
}
