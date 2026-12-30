import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { HashedValues } from '@aztec-labs/stdlib/tx';

/**
 * The preimages of hashed values (arguments, returns) during transaction execution.
 */
export class HashPreimages {
  private preimages: Map<bigint, Fr[]>;

  constructor(initialArguments: HashedValues[] = []) {
    this.preimages = new Map();
    for (const initialArg of initialArguments) {
      this.preimages.set(initialArg.hash.toBigInt(), initialArg.values);
    }
  }

  /** Creates a `HashPreimages` holding the preimages of `initialArguments`. */
  public static create(initialArguments: HashedValues[] = []) {
    return new HashPreimages(initialArguments);
  }

  /**
   * Gets preimage of a hash.
   * @param hash - The hash to get the preimage of.
   * @returns The preimage.
   */
  public getPreimage(hash: Fr): Fr[] | undefined {
    if (hash.isEmpty()) {
      return [];
    } else {
      return this.preimages.get(hash.toBigInt());
    }
  }

  /**
   * Stores values as the preimage of a hash.
   * @param values - The values to store.
   * @param hash - The hash of the values.
   */
  public store(values: Fr[], hash: Fr) {
    this.preimages.set(hash.toBigInt(), values);
  }
}
