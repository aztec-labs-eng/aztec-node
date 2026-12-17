// GENERATED FILE - DO NOT EDIT. RUN `yarn generate` or `yarn generate:data`
/* eslint-disable camelcase */
import type { NoirCompiledContract } from '@aztec-labs/stdlib/noir';

import AuthRegistry_6_0_0 from '../artifacts/AuthRegistry-6.0.0.json' with { type: 'json' };
import HandshakeRegistry_6_0_0 from '../artifacts/HandshakeRegistry-6.0.0.json' with { type: 'json' };
import HandshakeRegistry_unstable from '../artifacts/HandshakeRegistry-unstable.json' with { type: 'json' };
import MultiCallEntrypoint_6_0_0 from '../artifacts/MultiCallEntrypoint-6.0.0.json' with { type: 'json' };
import PostQuantumPublicKeyRegistry_unstable from '../artifacts/PostQuantumPublicKeyRegistry-unstable.json' with { type: 'json' };
import PublicChecks_6_0_0 from '../artifacts/PublicChecks-6.0.0.json' with { type: 'json' };
import type { ByStandardContractVersion } from './standard_contract_data.js';

/** Returns the compiled artifact of each version of the standard contracts. */
export const standardContractArtifacts: ByStandardContractVersion<() => Promise<NoirCompiledContract>> = {
  AuthRegistry: { '6.0.0': () => Promise.resolve(AuthRegistry_6_0_0) },
  MultiCallEntrypoint: { '6.0.0': () => Promise.resolve(MultiCallEntrypoint_6_0_0) },
  PublicChecks: { '6.0.0': () => Promise.resolve(PublicChecks_6_0_0) },
  HandshakeRegistry: {
    '6.0.0': () => Promise.resolve(HandshakeRegistry_6_0_0),
    unstable: () => Promise.resolve(HandshakeRegistry_unstable),
  },
  PostQuantumPublicKeyRegistry: { unstable: () => Promise.resolve(PostQuantumPublicKeyRegistry_unstable) },
};
