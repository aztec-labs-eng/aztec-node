# Oxide Relay

The part of the client of [Oxide](https://github.com/aztec-labs-eng/oxide) that finalizes withdrawals, for relayers. It is a port of the original code: see [NOTICE.md](./NOTICE.md).

A withdrawal from Oxide starts with a transaction on L2, which sends a message to the portal of a token on L1. The portal pays it if an enclave signs that the transaction is in an archive of a proven checkpoint. Anyone can get that signature from the fleet of enclaves of the deployment, at one URL. The registry of the portal has the keys of all its enclaves.

## Usage

```typescript
const state = await readPortalState(call, portal); // Compare the rollup, the version and the Outbox with your own
const { l2Token, teeRegistry, rollupVersion } = state;
const domain = { l1ChainId, rollupVersion, l1Portal: portal, l2Token, teeRegistry };

const effect = await chain.getTxEffect(txHash);
const withdrawal = await verifyWithdrawalInTx(domain, { txHash, finalizationData }, effect);
const input = await buildWithdrawalFinalizationInput(chain, withdrawal, archiveRoot);

const keys = decodeAttestationResponse(await post(fleetUrl, buildAttestationRequest()));
const enclave = await verifyEnclaveKeys(call, domain, keys);

const sealed = await sealWithdrawalFinalization(enclave, domain, input);
const output = await sealed.openResponse(await post(fleetUrl, sealed));
verifyWithdrawalFinalization(withdrawal, archiveRoot, enclave.address, output);
```

`call` reads from L1, `chain` from a node of L2, and `post` sends a request and returns the body of its response. The caller has them all, and also decides when to try again:

| Error | Meaning |
|---|---|
| `PermanentError` | The withdrawal is not valid, and will never be |
| `EnclaveRejected` | It is also a `PermanentError`. An enclave refused the request, or signed something else. |
| `EnclaveUnavailable` | The fleet did not return the response of an enclave. `getStepAfterFailure` says what to do. |
| `PortalError` | The portal or its registry does not have the expected values, which can change on L1 |
| Others | The node does not have the data, or not yet |

## Trust

Anyone can deploy a portal, a registry and a fleet, so a valid signature only means that this portal should take it.

- The URL and the host of a fleet prove nothing. The keys in an attestation do not either, until `verifyEnclaveKeys` finds them in the registry. Never seal a request to other keys.
- `readPortalState` returns what the portal says. The caller has to check that it is on its own rollup, or its message can never be consumed.
- What an enclave gets is public. It is encrypted because the protocol of the fleet has no other way.
- The chain has to be a trusted node. The witnesses that it returns are only checked by the enclave.

The signature has no deadline. The portal takes it for as long as the archive root of that checkpoint is the one that was signed, and until the withdrawal is paid.

## Tests

`fixtures/withdrawals.json` has withdrawals of a deployment that does not exist, with the requests and responses that the original code exchanges for them. The tests make the same requests, byte by byte, and open the sealed ones of the original. The same script wrote `oxide_withdrawals.json` in `relay-lib`, for the calls to L1.

**Nothing here was tested with a real enclave or portal.** The tests use those fixtures and a fake enclave, and those of the relayer a fake portal too. No end-to-end test covers a withdrawal.

To move the port to another commit of Oxide, compare the files in [NOTICE.md](./NOTICE.md) with that commit, change what is needed, and run the script with a built checkout of it:

```bash
node scripts/generate_fixtures.mjs <path to oxide>/yarn-project
```

`@aztec-labs/oxide-relay/test` has those fixtures, and an enclave that signs anything, for the tests of other packages.
