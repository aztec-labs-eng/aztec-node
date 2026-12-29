import type { EnvVar } from '@aztec-labs/foundation/config';
import type { RelayCore } from '@aztec-labs/relay-lib';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';

import { RelayerConfigError } from './errors.js';

/** The L2 apps whose requests an operator wants something from: to execute them, or the income of their latency tips. */
export class AllowedApps {
  /** Every app, which is what an operator without a list has. */
  public static readonly ALL = new AllowedApps(undefined);

  /** @param apps - Their addresses, or undefined if there is no list. */
  private constructor(public readonly apps: ReadonlySet<string> | undefined) {}

  /**
   * @param apps - The list of the operator, or undefined if there is none.
   * @throws RelayerConfigError if the list is empty, since it is not clear if that means all the apps or none.
   */
  public static fromSetting(env: EnvVar, apps: AztecAddress[] | undefined): AllowedApps {
    if (!apps) {
      return AllowedApps.ALL;
    }
    if (apps.length === 0) {
      throw new RelayerConfigError(`${env} has no apps. List at least one, or unset it to allow all of them.`);
    }
    return new AllowedApps(new Set(apps.map(app => app.toString())));
  }

  /** The app has to be the one in a core, since that is what the ledger authenticates and the ID commits to. */
  public has({ app }: Pick<RelayCore, 'app'>): boolean {
    return this.apps === undefined || this.apps.has(app.toString());
  }
}
