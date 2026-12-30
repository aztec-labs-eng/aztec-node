/**
 * Reads the URL of a server that relayers get arguments from. Returns undefined if they do not send requests to it, since
 * whoever makes the request chooses the URL, and it must not lead to the network of the operator. It has to be an
 * absolute HTTPS URL, with a host name instead of an IP address, the default port, and no user or password. These rules
 * are part of v1 of relay requests: all relayers have them, and a request with another URL is never executed.
 */
export function parseServerUrl(text: string): URL | undefined {
  // The URL parser accepts more than URLs: it drops whitespace, reads backslashes as slashes and tolerates a missing
  // host. Any of those would send the relayer to a URL other than the committed one.
  // eslint-disable-next-line no-control-regex
  if (!/^https:\/\/[^/?#@]+([/?#]|$)/i.test(text) || /[\u0000-\u0020\u007f\\]/.test(text) || !URL.canParse(text)) {
    return undefined;
  }
  const url = new URL(text);
  // The parser writes all the forms of an IPv4 address, such as `0x7f.1`, with four decimal numbers.
  const isIpAddress = url.hostname.startsWith('[') || /\.\d+$/.test(url.hostname);
  return isIpAddress || url.port !== '' ? undefined : url;
}
