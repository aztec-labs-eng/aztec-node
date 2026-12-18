// GENERATED FILE - DO NOT EDIT. RUN `yarn generate` or `yarn generate:data`
import type { NoirCompiledContract } from '@aztec-labs/stdlib/noir';

import type { ByStandardContractVersion } from './standard_contract_data.js';

// Cannot assert these imports as it's incompatible with bundlers like vite
// https://github.com/vitejs/vite/issues/19095#issuecomment-2566074352
// Even if now supported by all major browsers, the MIME type is replaced with
// "text/javascript"
// In the meantime, these lazy imports are INCOMPATIBLE WITH NODEJS
/** Imports the compiled artifact of each version of the standard contracts. */
export const standardContractArtifacts: ByStandardContractVersion<() => Promise<NoirCompiledContract>> = {
  AuthRegistry: { '6.0.0': async () => (await import('../artifacts/AuthRegistry-6.0.0.json')).default },
  MultiCallEntrypoint: { '6.0.0': async () => (await import('../artifacts/MultiCallEntrypoint-6.0.0.json')).default },
  PublicChecks: { '6.0.0': async () => (await import('../artifacts/PublicChecks-6.0.0.json')).default },
  HandshakeRegistry: {
    '6.0.0': async () => (await import('../artifacts/HandshakeRegistry-6.0.0.json')).default,
    unstable: async () => (await import('../artifacts/HandshakeRegistry-unstable.json')).default,
  },
  PostQuantumPublicKeyRegistry: {
    unstable: async () => (await import('../artifacts/PostQuantumPublicKeyRegistry-unstable.json')).default,
  },
};
