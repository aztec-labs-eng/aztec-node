import type { EnvVar } from '@aztec-labs/foundation/config';
import { type ExecutionPayload, RelayPayloadType, parseServerUrl } from '@aztec-labs/relay-lib';

import { RelayerConfigError } from './errors.js';

/** Longest name that DNS can have, without the dot at the end. */
const MAX_NAME_LENGTH = 253;

/** At least two labels, since a single one is a mistake or a name of the local network. */
const DNS_NAME = /^[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?(\.[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?)+$/;

/** The payloads whose handler data is the URL of a server. */
const TYPES_WITH_URL: number[] = [RelayPayloadType.PLAIN_HTTP, RelayPayloadType.OXIDE_WITHDRAWAL];

/** What the URL parser would take as something other than the name, or change. */
const NOT_IN_NAMES = /[\s/\\?#@:*%[\]]/;

/** The servers that requests to URLs of strangers can go to. Only by their exact names, so not those under them. */
export class AllowedHosts {
  /** Every host, which is what an operator without a list has. */
  public static readonly ALL = new AllowedHosts(undefined);

  private constructor(private readonly hosts: ReadonlySet<string> | undefined) {}

  /**
   * @param hosts - The list of the operator as it was written, or undefined if there is none.
   * @throws RelayerConfigError if the list is empty, or if an entry is not just a DNS name.
   */
  public static fromSetting(env: EnvVar, hosts: string[] | undefined): AllowedHosts {
    if (!hosts) {
      return AllowedHosts.ALL;
    }
    if (hosts.length === 0) {
      throw new RelayerConfigError(`${env} has no hosts. List at least one, or unset it to allow all of them.`);
    }
    return new AllowedHosts(
      new Set(
        hosts.map((entry, i) => {
          const url = NOT_IN_NAMES.test(entry) ? undefined : parseServerUrl(`https://${entry}/`);
          const name = url && getName(url);
          if (!name || name.length > MAX_NAME_LENGTH || !DNS_NAME.test(name)) {
            throw new RelayerConfigError(
              `entry ${i + 1} of ${env} is not a DNS name. Write each host without a scheme, port, path or wildcard.`,
            );
          }
          return name;
        }),
      ),
    );
  }

  /** Says which hosts they are, for the logs. */
  public describe(): string {
    return this.hosts ? `only ${[...this.hosts].join(', ')}` : 'on any host';
  }

  public has(url: URL): boolean {
    return this.hosts === undefined || this.hosts.has(getName(url));
  }

  /**
   * Returns whether a payload can be executed as far as its own URL says, if it has one. An L1 contract only names its
   * gateways when it is called, so those are not known here.
   */
  public hasServerOf({ payloadType, handlerData }: Pick<ExecutionPayload, 'payloadType' | 'handlerData'>): boolean {
    const url = TYPES_WITH_URL.includes(payloadType) ? parseServerUrl(handlerData.toString('utf8')) : undefined;
    return url === undefined || this.has(url);
  }
}

/** Returns the host of a URL in the only form that the list has. The parser already wrote it in lower case and Punycode. */
function getName({ hostname }: URL): string {
  return hostname.replace(/\.$/, '');
}
