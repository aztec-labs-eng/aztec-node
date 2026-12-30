# Developer changelog

Changes that contract, app and wallet developers have to act on, or will notice, in Aztec.nr, the PXE, Aztec.js and the CLI: public APIs and types, the behaviour of the PXE and its hooks, and the `aztec` and `aztec-wallet` commands developers run. Internal refactors, tests and CI do not belong here, and neither does anything only node operators see: that goes in the [operator changelog](./CHANGELOG-OPERATORS.md).

Each release line keeps its own copy of this file on its own branch. This one is `v6`, which ships the 6.x line; the v7 line's copy is on the `main` branch. An entry belongs on every branch whose releases carry the change, which for a backport means both.

At a stable release, the `## Unreleased` section becomes that version's section, and the developer part of the GitHub release notes is written from it. Write each entry for the developer who will read those notes, not for the reviewer of the PR.

## Format

Every version has one `###` section per component, each split into `#### New features`, `#### Breaking changes`, `#### Deprecations` and `#### Fixes`. `## Unreleased` keeps all of them, empty or not; a released version keeps only those with entries.

An entry goes under the component whose users have to act on it or will notice it: Aztec.nr for contract developers, including Noir tests written with `TestEnvironment`; PXE for wallet developers, including the PXE's hooks and its browser stores; Aztec.js for app developers, including `@aztec-labs/wallets` and `@aztec-labs/wallet-sdk`; CLI for the `aztec` and `aztec-wallet` commands. A change that asks something different of the users of two components gets an entry under each, each saying what those users see.

Each entry is one bullet, newest first: a bold sentence saying what changed, an (eventual) link to the PR, then what a developer sees and has to do. An entry written in the PR it describes can leave the link out, since it is added at release time. An entry written in another PR, such as a later docs PR, links the PR it describes.

A change to any of the following is breaking, and its entry says how to migrate:

- **aztec-nr API**: `pub` modules, functions, and anything else that would stop a developer's contracts and tests from compiling against the new version without source changes.
- **PXE API**: functions, parameters, and anything that might break the build of a wallet with no source changes. PXE itself depends on many packages which are published but are _not_ meant to be used directly by external developers, e.g. `simulator`. A good rule of thumb is whether there are currently any external dependents on the API in question.
- **CLI**: mostly the `aztec` CLI, e.g. commands or flags being renamed, behavioral changes, and anything that might break or cause undesired behavior in a script that invokes the CLI.
- **Wallet and aztec.js**: changes that affect application developers, such as those in the wallet interface, in common aztec.js functions and types, etc.

Note that changes to _internal_ interfaces, e.g. the aztec-nr <> PXE oracle interface, or the PXE's store layouts, are not considered breaking changes from the perspective of an external user. Deprecating something that keeps working is not breaking either: its entry goes under Deprecations and names the replacement. A breaking entry includes a diff when code has to change.

````markdown
- **`foo` is renamed `bar`** ([#123](https://github.com/aztec-labs-eng/aztec-node/pull/123)). The old name is
  removed, so code still calling it no longer compiles.

  ```diff
  - foo(x);
  + bar(x);
  ```
````

## Unreleased

### Aztec.nr

#### New features

- **`RelayPayload` has a constructor for each kind of relay request, in `relay_request_lib`:** `vanilla` for a plain call, `exit` for one that consumes L2-to-L1 messages, and `with_resolver` and `with_server` for one with arguments that the relayer looks up. They set the type and the flags, and add the ABI offset of the last argument. `MessageReference::from_message` computes the reference to a message from its sender, recipient and content, and `in_tx` points to one of an earlier transaction. The struct and the encoding do not change.
- **`RelayWithdrawal::finalization_payload`, in `relay_request_lib`, describes the L1 call that pays a withdrawal from the relay ledger.** An app that withdraws can pass it to `request_relay` in the same transaction, so that a relayer finalizes the withdrawal and its recipient needs no ETH.
- **`create_app_siloed_ecdh_shared_secret`, in `aztec::keys::ecdh_shared_secret`, creates an ECDH shared secret with a recipient, siloed to a contract**, and returns it in an `AppSiloedEcdhSharedSecret` with the ephemeral public key from which the recipient derives it. It replaces generating an ephemeral key pair with `generate_positive_ephemeral_key_pair` and siloing its shared secret by hand. If the recipient's address is invalid, it returns a random secret that the recipient cannot derive, instead of failing. The recipient gets the secret with `get_app_siloed_ecdh_shared_secret`, from the x-coordinate of the ephemeral public key.
- **Utility functions can take and return `EphemeralArray`s**, so they no longer need to return results in pages. A contract that calls another contract's utility function, with `self.call` or `call_utility_function`, gets a copy of each array the function returns, and the function gets a copy of each array the caller passes: neither sees the changes the other makes to its copy. An array can appear anywhere in the signature, such as in a struct's field, a tuple or an `Option`, but its elements cannot hold ephemeral arrays. Private and public external functions cannot take or return ephemeral arrays. In the signature a function's selector is computed from, an `EphemeralArray<T>` is declared as `[T]`: the signature of `foo(values: EphemeralArray<Field>)` is `foo([Field])`. A utility function with an ephemeral array in its signature needs a PXE on oracle interface 33.15 or later.
- **`view_hinted_notes` returns every matching note along with the information used to prove its existence**, in an `EphemeralArray<HintedNote<Note>>`, as `PrivateSet::view_hinted_notes` and in `aztec::note::note_getter`. It takes the same `NoteViewerOptions` as `view_notes`, which returns only the note content. A utility function can return them for a private function to prove with `assert_note_existed_by`.
- **`aztec::facts::custom_type_id` creates the type ids of a contract's own facts and fact collections** from their names, as in `custom_type_id("ORDER_PLACED")`. The ids never clash with those of Aztec.nr's own facts.
- **`ResolvedTx::block_reference()` returns the block that included the transaction**, e.g. to use as the origin block of a retractable fact.
- **Unconstrained onchain messages can establish post-quantum non-interactive handshakes**, whose secrets stay private even if the recipient's address key is broken, for example with a quantum computer. The PXE's default strategy establishes one, through the handshake registry's new `post_quantum_non_interactive_handshake`, for an unconstrained message without a `via_` method to a recipient who has registered a post-quantum public key, even if the sender has a handshake with them that is not post-quantum. If the PXE can use the recipient's tagging key, or the sender has a post-quantum handshake with them, it uses that instead. Contracts cannot require one: whether a message is post-quantum is the wallet's choice, and a wallet whose strategy chooses such a handshake for a recipient without a post-quantum public key makes the delivery fail. These handshakes don't support constrained delivery, so a later constrained message to the recipient establishes another handshake. Their `details` equal `HandshakeDetails::post_quantum_non_interactive()`. In Noir tests, `MessagingSecretStrategy::post_quantum_non_interactive_handshake()` selects the strategy, `txe_oracles::derive_post_quantum_public_key` returns the post-quantum public key of a `TestEnvironment` account, and `register_post_quantum_public_key`, in `aztec::test::helpers::post_quantum`, registers it, or the invalid key `make_invalid_post_quantum_public_key` returns.
- **Different contracts can make their first constrained deliveries with the same handshake in concurrent transactions.** The handshake registry's `validate_handshake_for_constrained_delivery` emits no notes, nullifiers or logs, so transactions that validate the same handshake no longer conflict.
- **Noir tests can establish interactive handshakes**, with `TestEnvironmentOptions::with_interactive_handshakes_signed()`. The test environment then signs interactive handshakes for their recipients, as the recipients' wallets would, so a test can call the registry's `interactive_handshake` or deliver messages with `MessagingSecretStrategy::interactive_handshake()`. The recipient must be an account created in the test. Without the option, the registry's requests for a recipient's signature fail, as they do in a wallet that answers none.
- **A contract can create a message from an account to itself that another account emits**, with the newly public `get_recipient_tsk_messaging_secret` (in `aztec::messages::delivery::messaging_secret_derivation`), `raw_tag_from_secret_and_index` and `unconstrained_log_tag_from_raw_tag` (in `aztec::messages::delivery`), and `aes256::encrypt_with_messaging_secret` (in `aztec::messages::encryption`). A message encrypted with the account's recipient-tsk messaging secret, in a log tagged with `unconstrained_log_tag_from_raw_tag(raw_tag_from_secret_and_index(secret, index))` that holds the `salt` and then the `ciphertext` of its `EncryptedMessage`, is found like the messages delivered with `via_recipient_tsk_secret`. The index must be reserved first, with the PXE's `reserveTaggingIndex`.
- **Offchain messages can be post-quantum.** If the recipient has registered a post-quantum public key, `MessageDelivery::offchain()` encrypts the message with a hybrid secret, so that it stays private even if the recipient's address key is broken, for example with a quantum computer. If they have not registered, the message is encrypted with a secret derived from their address key, as before. The wallet can refuse the latter, as it is less secure, which makes the delivery fail. All offchain messages have 55 fields, so they don't reveal whether they are post-quantum.
- **`do_sync_state_with_secrets` syncs with only the messaging secrets a custom sync handler selects**, in a `SyncSecretsOptions`. A contract that calls it needs a PXE on oracle interface 33.7 or later. `get_incoming_handshake_messaging_secrets`, in `aztec::messages::delivery::handshake`, returns the messaging secrets of the handshakes established with an account, each with the delivery modes it supports, to pass to `with_provided_secrets`.
- **`MessagingSecretStrategy::recipient_tsk()` selects the `recipient-tsk` strategy in Noir tests** ([#642](https://github.com/aztec-labs-eng/aztec-node/pull/642)), set with `with_default_messaging_secret_strategy`. It is also the default strategy PXE uses if the recipient keys are in scope, so unconstrained sends to any `TestEnvironment` account, self-sends included, also use it.

#### Breaking changes

- **`get_public_keys`, `get_public_keys_and_partial_address` and their `try_` variants only return the public keys of accounts in the execution's scopes.** For any other account, the first two now fail and the `try_` variants return `None`, as they do for an account that is not registered in the PXE. This includes contracts compiled with earlier versions of Aztec.nr. An account's secret keys could already only be used with the account in scope, so contracts that read its public keys to request them need no change, but they fail with `Public keys not registered for account` instead of `Key validation request denied` if the account is not in scope. `get_contract_instance` also fails for an account outside the scopes, since an instance holds public keys, unless a contract requests its own instance. To read the public keys or the instance of another account, add it to the scopes: with `additionalScopes` in Aztec.js, and in Noir tests with `with_additional_scopes`, or in the scopes passed to `execute_utility`. While a contract syncs, only the account being synced is in scope, regardless of `additionalScopes`. A custom sync hook or message handler that reads the public keys of any other account must use the `try_` variants and handle `None`, and it cannot read that account's instance.
- **An `EphemeralArray` cannot be at slot zero.** Every operation on an array at slot zero now makes the execution fail, whether the array was created with `EphemeralArray::at(0)` or `EphemeralArray::empty_at(0)`, or comes from a zeroed value, such as those `std::mem::zeroed()` returns. This includes contracts compiled with earlier versions of Aztec.nr. Create the array at a random slot instead, or at a nonzero one:

  ```diff
  - let values: EphemeralArray<Field> = EphemeralArray::empty_at(0);
  + let values: EphemeralArray<Field> = EphemeralArray::empty();
  ```

- **A contract can only store its own events, and can only store notes and events for accounts in the execution's scopes.** `enqueue_event_for_validation` with the address of another contract, and `validate_and_store_enqueued_notes_and_events` with a `scope` outside the execution's scopes, now make the execution fail. Contracts that leave message processing to Aztec.nr need no change. In Noir tests, `TestEnvironment::discover_note` and `discover_note_at` fail if the note's owner is not an account of the test environment: create the owner with `create_light_account` or another of its account functions.
- **Messages are encrypted with AES-256 instead of AES-128**, in contracts compiled with this version's Aztec.nr, which need a PXE on oracle interface 33.19 or later. A message holds as many fields as before. Encrypting one requires more gates in constrained delivery, about 5,000 more for 5 fields and 10,000 more for the maximum of 12. `derive_aes_symmetric_key_and_iv_from_shared_secret` is removed, as it derived AES-128 keys. Use `derive_aes_symmetric_key_and_iv_from_encryption_secret`, in `aztec::messages::encryption::aes256`, which derives AES-256 ones, and decrypt with the new `try_aes256_decrypt`, in `aztec::oracle::aes256_decrypt`:

  ```diff
  - use aztec::messages::encryption::aes128::derive_aes_symmetric_key_and_iv_from_shared_secret;
  - use aztec::oracle::aes128_decrypt::try_aes128_decrypt;
  - use std::aes128::aes128_encrypt;
  + use aztec::messages::encryption::aes256::derive_aes_symmetric_key_and_iv_from_encryption_secret;
  + use aztec::oracle::aes256_decrypt::try_aes256_decrypt;
  + use std::aes256::aes256_encrypt;

  - let (sym_key, iv) = derive_aes_symmetric_key_and_iv_from_shared_secret::<1>(secret)[0];
  - let ciphertext = aes128_encrypt(plaintext, iv, sym_key);
  + let (sym_key, iv) = derive_aes_symmetric_key_and_iv_from_encryption_secret::<1>(secret)[0];
  + let ciphertext = aes256_encrypt(plaintext, iv, sym_key);
  ```

- **`offchain_receive` takes an `EphemeralArray<OffchainMessage>`, so it receives any number of messages in one call**, in contracts compiled with this version's Aztec.nr. `MAX_OFFCHAIN_MESSAGES_PER_RECEIVE_CALL` is removed, and `aztec::messages::processing::offchain::receive` takes an `EphemeralArray<OffchainMessage>` too. Aztec.js callers keep passing a plain array. Noir tests pass `env.offchain_messages()` straight to `offchain_receive`:

  ```diff
  - let batch: BoundedVec<_, MAX_OFFCHAIN_MESSAGES_PER_RECEIVE_CALL> = env.offchain_messages().to_bounded_vec();
  - env.execute_utility([sender, recipient], Token::at(token).offchain_receive(batch));
  + env.execute_utility([sender, recipient], Token::at(token).offchain_receive(env.offchain_messages()));
  ```

- **Poseidon2 encryption is removed**: the `aztec::messages::encryption::poseidon2` module, with `poseidon2_encrypt` and `poseidon2_decrypt`. Aztec.nr does not use it to encrypt messages. A contract that uses it can copy the module from an earlier release, or encrypt with `aztec::messages::encryption::aes256` instead.
- **`WithHash::get_value`, `ResolvedTaggingStrategy::is_unconstrained_secret`, `aztec::hash::compute_public_bytecode_commitment` and the `PartialNote` trait are removed**, since nothing used them. Instead of `WithHash::get_value`, use the value that was passed to `WithHash::new`. The others have no replacement.
- **`view_notes` and `PrivateSet::view_notes` return every matching note, in an `EphemeralArray`**, so contracts no longer read notes in pages of `MAX_NOTES_PER_PAGE` with one call per page. `NoteViewerOptions` loses `limit`, `offset`, `set_limit` and `set_offset`. Read the notes with `len()` and `get(i)`, or with `for_each`, `map` and `filter`. A utility function can return the `EphemeralArray` as it is. Contracts built with this version need a PXE on oracle interface 33.14 or later.

  ```diff
  - let options = NoteViewerOptions::new().set_offset(offset);
  - let notes = set.view_notes(options);
  - for i in 0..options.limit {
  -     if i < notes.len() {
  -         balance += notes.get_unchecked(i).value;
  -     }
  - }
  + let notes = set.view_notes(NoteViewerOptions::new());
  + for i in 0..notes.len() {
  +     balance += notes.get(i).value;
  + }
  ```

- **Notes must implement `Serialize` and `Deserialize`**, or `#[note]` and `#[custom_note]` fail to compile, since `view_notes` returns notes in an `EphemeralArray`. Derive them above the note macro:

  ```diff
  - #[derive(Eq, Packable)]
  + #[derive(Deserialize, Eq, Packable, Serialize)]
    #[note]
    pub struct MyNote {
  ```

- **`TestEnvironment::offchain_messages` returns every message the last call emitted, in an `EphemeralArray<OffchainMessage>`**, instead of at most 64 in a `BoundedVec`. Code that reads it with `len()` and `get(i)` needs no change. Tests built with this version need a test environment on TXE oracle version 15.

- **`do_sync_state_without_handshake_discovery` is removed.** A custom sync handler that called it calls `do_sync_state_with_secrets` with `SyncSecretsOptions::new().with_all_kinds()`, from `aztec::messages::discovery::sync_secrets_options`, which syncs with the same messaging secrets.

  ```diff
  - do_sync_state_without_handshake_discovery(contract_address, compute_note_hash, compute_note_nullifier, process_custom_message, offchain_inbox_sync, scope);
  + do_sync_state_with_secrets(contract_address, compute_note_hash, compute_note_nullifier, process_custom_message, offchain_inbox_sync, scope, SyncSecretsOptions::new().with_all_kinds());
  ```

- **The handshake registry keeps every handshake of a sender with a recipient, and its `get_app_siloed_secrets` is renamed `get_outgoing_handshakes` and returns all of them, newest first, with each one's details along with its app-siloed secrets.** Storing a handshake no longer replaces the sender's previous one with the recipient. The function returns an `EphemeralArray<OutgoingHandshake>`. Each one's `secrets` are the `AppSiloedHandshakeSecrets` the function returned before, and its `details` record how the handshake was established, whether it is post-quantum, and, with `supports_constrained_delivery()`, whether it supports constrained delivery. Compare the `details` with `HandshakeDetails::non_interactive()`, `HandshakeDetails::interactive()` or `HandshakeDetails::post_quantum_non_interactive()`. These types and `get_preferred_outgoing_handshake_for_constrained_delivery` are in `aztec::messages::delivery::handshake`, where `GET_APP_SILOED_SECRETS_SELECTOR` is renamed `GET_OUTGOING_HANDSHAKES_SELECTOR`. A contract that wants the secrets of the handshake constrained delivery reuses, the newest post-quantum handshake that supports it or else the newest that supports it, calls `get_preferred_outgoing_handshake_for_constrained_delivery` instead of the registry.

  ```diff
  - let secrets = self.call(registry.get_app_siloed_secrets(sender, recipient));
  + let secrets = get_preferred_outgoing_handshake_for_constrained_delivery(sender, recipient).map(|handshake| handshake.secrets);
  ```

- **The handshake registry's `validate_handshake` is renamed `validate_handshake_for_constrained_delivery`, and rejects a handshake that does not support constrained delivery.** It accepts every handshake stored for the sender and recipient, not only the newest. `VALIDATE_HANDSHAKE_SELECTOR` is renamed `VALIDATE_HANDSHAKE_FOR_CONSTRAINED_DELIVERY_SELECTOR`, in `aztec::messages::delivery::handshake`.

  ```diff
  - self.call(registry.validate_handshake(sender, recipient, secrets));
  + self.call(registry.validate_handshake_for_constrained_delivery(sender, recipient, secrets));
  ```

- **`TestEnvironment::execute_utility` and `execute_utility_opts` take the accounts in scope as their first argument.** A utility function run from a Noir test now sees only the notes and secrets of those accounts, as it does when run from a wallet, instead of those of every account in the environment. Pass the accounts whose private information the function reads, or `[]` if it reads none. An address set with `ExecuteUtilityOptions::with_from` is not in scope unless it is also passed. Only the accounts in scope are synced, which makes these calls faster in tests with many accounts or contracts.

  ```diff
  - env.execute_utility(Token::at(token).balance_of_private(owner));
  + env.execute_utility([owner], Token::at(token).balance_of_private(owner));
  ```

- **The `shared` field of `AppSiloedHandshakeSecrets`, in `aztec::messages::delivery::handshake`, is replaced by `pre_messaging_secret`, and its new `messaging_secret()` returns the messaging secret of the handshake's messages.** The old field is removed, so code still using it no longer compiles.

  ```diff
  - let secret = secrets.shared;
  + let secret = secrets.messaging_secret();
  ```

- **The handshake registry protects each handshake from forgery with a nullifier, so `protect_from_forgery`, `forgery_protected_eph_pk` and `DiscoveredHandshake` are removed from `aztec::messages::delivery::handshake`, and its `get_non_interactive_handshakes` is renamed `get_incoming_handshakes` and returns each handshake's pre messaging secret and details.** Each handshake the registry stores is a single field, its handshake secret, and storing it emits a nullifier, so a transaction that stores the same handshake secret again is rejected. `get_incoming_handshakes` takes no `page_offset` and returns an `EphemeralArray<IncomingHandshake>` with every handshake discovered for the recipient, interactive ones included. Each `IncomingHandshake` holds the handshake's pre messaging secret for the calling contract, instead of its ephemeral public key, and its `details`, whose `supports_constrained_delivery()` says whether its messages can be delivered under constrained delivery. `HandshakePage` and `MAX_HANDSHAKES_PER_PAGE` are removed, and `GET_NON_INTERACTIVE_HANDSHAKES_SELECTOR` is renamed `GET_INCOMING_HANDSHAKES_SELECTOR`. Contracts compiled with this version use a standard handshake registry at a new address, which holds none of the handshakes established through the earlier one.

  ```diff
  - let handshake = page.items.get(i);
  - let eph_pk = forgery_protected_eph_pk(handshake.eph_pk, recipient_point);
  - let secret = get_shared_secret(recipient, eph_pk, contract_address).unwrap();
  + let pre_messaging_secret = handshakes.get(i).pre_messaging_secret;
  ```

- **`deliver_offchain_message` is removed.** Notes and events are delivered offchain with `MessageDelivery::offchain()`, which encrypts them for the recipient, and so is any other message, with `do_private_message_delivery`, from `aztec::messages::delivery`, which takes its plaintext.

  ```diff
  - deliver_offchain_message(ciphertext, recipient);
  + do_private_message_delivery(context, || plaintext, Option::none(), recipient, MessageDelivery::offchain());
  ```

- **`OffchainMessage.ciphertext` is renamed `payload` and has a larger capacity, and `OffchainMessageWithTx` has a `message` field instead of `message_ciphertext`, and a new `messaging_secret` field.** The payload has 55 fields, and `offchain_receive` rejects any other length, including the 15 fields of the messages of contracts compiled against earlier versions. Code that spells out its capacity replaces `MESSAGE_CIPHERTEXT_LEN` with `OFFCHAIN_MESSAGE_PAYLOAD_LEN`, from `aztec::messages::offchain_messages`. Custom `OffchainInboxSync` functions create each `OffchainMessageWithTx` they return from what `OffchainMessage::unmask_payload`, from `aztec::messages::processing::offchain`, returns for its message, and skip the messages it returns `None` for, which cannot be processed.

  ```diff
  - let ciphertext: BoundedVec<Field, MESSAGE_CIPHERTEXT_LEN> = message.ciphertext;
  + let payload: BoundedVec<Field, OFFCHAIN_MESSAGE_PAYLOAD_LEN> = message.payload;

  - messages.push(OffchainMessageWithTx { message_ciphertext: message.ciphertext, resolved_tx });
  + let maybe_unmasked = message.unmask_payload(contract_address);
  + if maybe_unmasked.is_some() {
  +     let unmasked = maybe_unmasked.unwrap();
  +     messages.push(
  +         OffchainMessageWithTx { message: unmasked.message, messaging_secret: unmasked.messaging_secret, resolved_tx },
  +     );
  + }
  ```

- **The `MessageEncryption` trait and the `AES128` type are removed** ([#662](https://github.com/aztec-labs-eng/aztec-node/pull/662)). Their operations are free functions in `aztec::messages::encryption::aes256`, so code that imports the trait no longer compiles. Messages are no longer encrypted with the recipient's address keys: `encrypt_with_messaging_secret` encrypts with a messaging secret, and returns an `EncryptedMessage`, from `aztec::messages::encryption`, which holds the encryption's salt apart from the ciphertext. `AES128::decrypt` has no replacement: `process_message_ciphertext` decrypts a message with its messaging secret.

  ```diff
  - use aztec::messages::encryption::{aes128::AES128, message_encryption::MessageEncryption};
  + use aztec::messages::encryption::{aes256, EncryptedMessage};

  - let ciphertext = AES128::encrypt(plaintext, recipient, contract_address);
  + let message = aes256::encrypt_with_messaging_secret(plaintext, messaging_secret);
  ```

- **Contracts compiled with this version do not process the messages of contracts compiled against Aztec.nr 6.2 or earlier, so we do not recommend upgrading a contract from those versions to this one.** By default, the upgraded contract does not find the notes and events of the messages sent before the upgrade, and its sync fails while its offchain inbox holds a message received before the upgrade. Contracts compiled against Aztec.nr 6.2 or earlier keep working with this version's PXE.
- **Onchain messages are encrypted with the messaging secret that tags them** ([#651](https://github.com/aztec-labs-eng/aztec-node/pull/651)), instead of with a Diffie-Hellman exchange against the recipient's address keys. Contracts compiled with this version need a PXE on oracle interface 33.19 or later. `process_message_ciphertext` takes an `EncryptedMessage`, from `aztec::messages::encryption`, instead of the ciphertext, and the message's messaging secret after it. For a message found by a tag, the log's field after the tag is the `salt` of its `EncryptedMessage`, the fields after that one are its `ciphertext`, and its messaging secret is the one that produced the tag; for an offchain message, pass `OffchainMessageWithTx.message` and `OffchainMessageWithTx.messaging_secret`. `EPH_PK_X_SIZE_IN_FIELDS` is renamed `SALT_SIZE_IN_FIELDS`.

  ```diff
   process_message_ciphertext(
       contract_address,
       compute_note_hash,
       compute_note_nullifier,
       process_custom_message,
  -    message_ciphertext,
  +    message,
  +    messaging_secret,
       resolved_tx,
       recipient,
   );
  ```

#### Deprecations

- **`get_next_tagging_index` moves from `aztec::oracle::notes` to `aztec::oracle::tags`.** The old path still works and is deprecated.
- **`generate_ephemeral_key_pair`, `EventSelector::from_u32`, `AuthorizationSelector::from_u32` and `FieldCompressedString::is_eq` are deprecated.** They still work. Use `generate_positive_ephemeral_key_pair`, the `from_field` of the `FromField` trait and `==` instead.
- **Storing data in capsules is deprecated**: `CapsuleArray::at`, and `store`, `delete` and `copy` in `aztec::oracle::capsules`. They still work. For data that only lives during a transaction, use an `EphemeralArray`, or a `TransientArray` if multiple calls to the contract share it. For data that must be persisted, use facts, which the PXE deletes if a reorg prunes the block they originate from. The documentation of `aztec::facts` now explains how to use them, including how to model a process as a state machine and when to terminate it. `load` is not deprecated, as it is how a contract reads the capsules that an app attaches to a transaction with Aztec.js.
- **`MESSAGE_CIPHERTEXT_SIZE_IN_FIELDS` replaces `MESSAGE_CIPHERTEXT_LEN`** in `aztec::messages::encoding`. Drop `MESSAGE_CIPHERTEXT_LEN`, which is deprecated, although Noir does not warn on it: despite its name, it is not the size of a message's ciphertext, as it also counts the salt that precedes the ciphertext in a log, so it is 15 where the ciphertext has 14 fields. Code that uses it for the length of a log after its tag uses `PRIVATE_LOG_CIPHERTEXT_LEN`, from `aztec::protocol::constants`, instead, and code that uses it for the size of a message's ciphertext, such as that of an `EncryptedMessage`, uses `MESSAGE_CIPHERTEXT_SIZE_IN_FIELDS`.
- **`MAX_NOTES_PER_PAGE` and `BalanceSet::balance_of_with_offset` are deprecated**, since `view_notes` returns every note. A contract that returns notes in pages defines its own page size, and `balance_of` replaces `balance_of_with_offset`. Noir does not warn on `MAX_NOTES_PER_PAGE`.
- **`compute_arbitrary_secret_messaging_secret` replaces `compute_directional_app_secret`** in `test::helpers::messaging_secret_strategy`. The old name still works and is deprecated.
- **`try_aes128_decrypt` is deprecated**, in `aztec::oracle::aes128_decrypt`. It still works. Encrypt with `std::aes256` and decrypt with `try_aes256_decrypt`, in `aztec::oracle::aes256_decrypt`, instead.

- **`try_get_sk_app` replaces `get_nhk_app`, `get_ovsk_app` and `get_key_validation_request`.** The old functions still work and are deprecated. `try_get_sk_app`, in `aztec::keys::getters`, takes the type of the key (`KeyType::nullifier_hiding()`, `incoming_viewing()`, `outgoing_viewing()` or `tagging()`), and returns `None` instead of failing when no account in scope has the key. Code that relied on the failure calls `expect` on the result.

  ```diff
  - let secret = get_nhk_app(npk_m_hash);
  + let secret = try_get_sk_app(npk_m_hash, KeyType::nullifier_hiding()).expect("nullifier hiding key not in scope");
  ```

- **Tagging secrets are renamed messaging secrets** ([#646](https://github.com/aztec-labs-eng/aztec-node/pull/646)). The old names still work and are deprecated. `get_address_derived_messaging_secret`, in `aztec::oracle::tags`, replaces `get_app_address_derived_tagging_secret` and `get_app_tagging_secret`, in `aztec::oracle::notes`. In `aztec::messages::delivery`, `ResolvedMessagingSecretStrategy` replaces `ResolvedTaggingStrategy`. On `TestEnvironmentOptions`, `with_default_messaging_secret_strategy` and `with_default_messaging_secret_strategy_all_modes` replace `with_default_tag_secret_strategy` and `with_default_tag_secret_strategy_all_modes`. The `test::helpers::messaging_secret_strategy` module and its `MessagingSecretStrategy` replace `test::helpers::tagging_secret_strategy` and its `TaggingSecretStrategy`. Noir warns on the old function names only, not on the old type and module names.

#### Fixes

- **A message to an invalid address no longer fails.** Whoever picks a contract's recipient could make its transactions impossible by picking an invalid address: constrained delivery without a `via_` method failed, as did `via_non_interactive_handshake` and `via_interactive_handshake`. Aztec.nr now delivers a message to an invalid address with a random secret, whatever its delivery mode and `via_` method, without consulting the wallet or calling the handshake registry. The transaction succeeds and looks like any other, but nobody can find the message: a constrained message emits a nullifier like any other. Contracts get the fix once recompiled. The handshake registry also establishes every kind of handshake with an invalid address, with a random secret and, for an interactive one, without a signature. `random_app_siloed_hybrid_shared_secret`, new in `aztec::keys::hybrid_shared_secret`, creates a hybrid shared secret that nobody can derive.
- **Noir tests see the L2-to-L1 messages of the transactions they make.** `get_tx_effect`, `get_tx_effects` and `get_tx_effects_with_block` returned an empty `l2_to_l1_msgs` for the transactions of a `TestEnvironment`. It now has the hash of each message, for the transactions made with `call_private` and `call_public`.
- **Contracts discover notes faster.** Aztec.nr no longer looks for notes whose nonce doesn't match the position of their hash in the transaction, which the kernels cannot produce. Finding a note's nonce now takes two hashes per note hash in the transaction instead of a fixed 128. Contracts get the improvement once recompiled.
- **A utility function called from a private function sees the notes and nullifiers the transaction created before the call**, as the private function itself does. These used to only see settled state, so e.g. several sends in one transaction to a recipient with no handshake each established a new handshake. The later sends now reuse the handshake the first one establishes instead of replacing it. The change is in the PXE, so contracts need no recompilation. A utility function's initialization check still fails in the transaction that initializes the contract, as the public part of initialization hasn't run yet, now with `Contract initialization is not yet settled`.

- **A note owned by another account in the same PXE no longer breaks the recipient's sync.** When a note's message reached an account other than its owner, for example through `deliver_to`, and the owner was another account in the recipient's PXE, the recipient's sync of that contract failed with `Key validation request denied`, and every later sync failed the same way. Discovery now skips such a note, as it already did for owners the PXE doesn't know. Notes declared with `#[note]` and `UintNote` get the fix once their contract is recompiled, and the recompiled contract needs a PXE on oracle interface 33.6 or later. A note with its own `compute_nullifier_unconstrained` should get the key with the new `try_get_sk_app`, which returns `None` when no account in scope has it.

  ```diff
  - try_get_public_keys(owner).map(|public_keys| {
  -     let secret = get_nhk_app(public_keys.npk_m_hash);
  -     compute_note_nullifier(note_hash_for_nullification, [secret])
  - })
  + try_get_public_keys(owner)
  +     .and_then(|public_keys| try_get_sk_app(public_keys.npk_m_hash, KeyType::nullifier_hiding()))
  +     .map(|secret| compute_note_nullifier(note_hash_for_nullification, [secret]))
  ```

### PXE

#### New features

- **The `authorizeUtilityCall` hook sees the contents of each ephemeral array a contract passes to another contract's utility function.** Each array in the request's `args` is replaced by its contents, its length followed by its elements, so decoding `args` with the target function's parameter types gives the values passed.
- **The sender's copy of a handshake stays private from someone able to break the sender's address key**, for example with a quantum computer. The copy holds the handshake secret, from which the secrets of the messages sent with the handshake derive, and the handshake registry now delivers it with a secret derived from the sender's tagging secret key instead of from their address key. An interactive handshake whose shared secret is post-quantum is therefore post-quantum too.
- **Recipients discover the interactive handshakes they sign**, with no need to register them. The sender emits a message that the recipient creates, from which the recipient's PXE discovers the handshake. A PXE restored from an account's keys therefore finds the messages of these handshakes too. `PXE.reserveTaggingIndex` reserves the tagging index that the recipient's wallet creates that message with: the PXE uses it for no other message until the reservation expires, 24 hours after the PXE's latest synced block. At most 84 indexes can be reserved or pending finalization at a time for each account and contract.
- **Wallets can refuse to deliver messages that are not post-quantum**, with the new `authorizeClassicalDelivery` hook. The PXE calls it for each message, offchain or onchain, whose messaging secret someone able to break elliptic curve keys, for example with a quantum computer, can compute, whether the wallet or the contract chose how to derive the secret. This includes every message sent with an existing non-interactive handshake that is not post-quantum, not only the one that establishes it. The request's `deliveryMode` says how the message is delivered. If the hook denies the delivery, the execution fails. The delivery is authorized if there is no hook. Contracts compiled against an earlier Aztec.nr deliver such messages without calling the hook.
- **Offchain messages can be post-quantum**, which they are if their recipient has registered a post-quantum public key. Contracts compiled against an earlier Aztec.nr deliver messages that are not post-quantum.
- **The `recipient-tsk` messaging secret strategy derives a message's secret from the recipient's tagging secret key** ([#642](https://github.com/aztec-labs-eng/aztec-node/pull/642)). Unlike with an address-derived secret, an attacker who breaks the recipient's address key, for example with a quantum computer, cannot compute its tags. It can only be used for unconstrained delivery to a recipient whose keys the PXE holds and who is in the execution's scopes, which `MessagingSecretStrategyRequest.recipientTskAvailable` reports. The send fails otherwise.

#### Breaking changes

- **`DELIVERY_MODE`, in `@aztec-labs/pxe/simulator`, is renamed `ONCHAIN_DELIVERY_MODE`**, after the `OnchainDeliveryMode` type it maps. `DELIVERY_MODE` now maps the new `DeliveryMode` enum of `@aztec-labs/stdlib/logs`, which includes offchain delivery.
- **`isEphemeralArrayMapping`, in `@aztec-labs/pxe/simulator`, is removed**, since nothing used it. It has no replacement.
- **`getStandardContracts`, in `@aztec-labs/standard-contracts`, replaces the getter of each standard contract, such as `getStandardAuthRegistry`, and returns every version of each.** A contract calls the version of a standard contract that its release of Aztec.nr does, so a PXE needs all of them: contracts compiled with Aztec.nr 6.0 to 6.2 fail if it does not have the handshake registry of those releases. A wallet that does not pass a `preloadedContractsProvider` needs no change, since the PXE preloads every version, and Aztec.nr's reads from each version need no authorization. A provider replaces what the PXE preloads, so a wallet that passes one moves from the getters to `getStandardContracts`. The getters' imports, `@aztec-labs/standard-contracts/auth-registry` and the like, become `@aztec-labs/standard-contracts`, and `@aztec-labs/standard-contracts/auth-registry/lazy` and the like become `@aztec-labs/standard-contracts/lazy`, which loads each artifact only when it is needed. Each contract it returns has a `version`, named after the first stable release that shipped it, or `'unstable'` if none has. `getPublishableStandardContracts()` is replaced by `getStandardContracts(publishableStandardContracts)`.

  A wallet that preloads some standard contracts passes their names, and gets every version of each:

  ```diff
  - import { getStandardAuthRegistry } from '@aztec-labs/standard-contracts/auth-registry/lazy';
  - import { getStandardMultiCallEntrypoint } from '@aztec-labs/standard-contracts/multi-call-entrypoint/lazy';
  + import { getStandardContracts } from '@aztec-labs/standard-contracts/lazy';

   preloadedContractsProvider: {
  -  getPreloadedContracts: async () => [await getStandardMultiCallEntrypoint(), await getStandardAuthRegistry()],
  +  getPreloadedContracts: () => getStandardContracts(['MultiCallEntrypoint', 'AuthRegistry']),
   },
  ```

  A wallet that preloads a single version of a contract filters on it. Contracts compiled with a release that uses another version then fail when they call it:

  ```diff
  - import { getStandardHandshakeRegistry } from '@aztec-labs/standard-contracts/handshake-registry/lazy';
  + import { getStandardContracts } from '@aztec-labs/standard-contracts/lazy';

   preloadedContractsProvider: {
  -  getPreloadedContracts: async () => [await getStandardHandshakeRegistry()],
  +  getPreloadedContracts: async () =>
  +    (await getStandardContracts(['HandshakeRegistry'])).filter(({ version }) => version === '6.0.0'),
   },
  ```

  A wallet that adds contracts of its own to the standard ones adds them to all of them:

  ```diff
  - import { getStandardAuthRegistry } from '@aztec-labs/standard-contracts/auth-registry/lazy';
  - import { getStandardHandshakeRegistry } from '@aztec-labs/standard-contracts/handshake-registry/lazy';
  - import { getStandardMultiCallEntrypoint } from '@aztec-labs/standard-contracts/multi-call-entrypoint/lazy';
  + import { getStandardContracts } from '@aztec-labs/standard-contracts/lazy';

   preloadedContractsProvider: {
  -  getPreloadedContracts: async () => [
  -    await getStandardMultiCallEntrypoint(),
  -    await getStandardAuthRegistry(),
  -    await getStandardHandshakeRegistry(),
  -    ...myContracts,
  -  ],
  +  getPreloadedContracts: async () => [...(await getStandardContracts()), ...myContracts],
   },
  ```

- **`@aztec-labs/standard-contracts/data` holds the data of each version of the standard contracts**, as in `StandardContractAddress.HandshakeRegistry['6.0.0']`, where a version is named after the first stable release that shipped it. `StandardContractAddress.AuthRegistry` was an address, and is now a record of the versions. `LatestStandardContractAddress.AuthRegistry` is the address that contracts compiled with the same release call, and code acting for a contract compiled with an earlier release uses the version of that release instead. `StandardContractSalt`, `StandardContractClassId`, `StandardContractClassIdPreimage`, `StandardContractInitializationHash` and `StandardContractPrivateFunctions` have the same form. The constants of each contract, such as `STANDARD_AUTH_REGISTRY_ADDRESS`, `STANDARD_AUTH_REGISTRY_CLASS_ID` and `STANDARD_AUTH_REGISTRY_SALT`, are removed, because they changed meaning between releases. The artifacts, such as `AuthRegistryArtifact` or what `getAuthRegistryArtifact()` returns, are the `artifact` of what `getStandardContracts` returns.

  ```diff
  - import { STANDARD_AUTH_REGISTRY_ADDRESS } from '@aztec-labs/standard-contracts/auth-registry/constants';
  - import { StandardContractAddress } from '@aztec-labs/standard-contracts/data';
  + import { LatestStandardContractAddress } from '@aztec-labs/standard-contracts/data';

  - const authRegistry = STANDARD_AUTH_REGISTRY_ADDRESS;
  - const handshakeRegistry = StandardContractAddress.HandshakeRegistry;
  + const authRegistry = LatestStandardContractAddress.AuthRegistry;
  + const handshakeRegistry = LatestStandardContractAddress.HandshakeRegistry;
  ```

- **The new `new-post-quantum-non-interactive-handshake` messaging secret strategy establishes a non-interactive handshake whose secret stays private from someone able to break elliptic curve keys**, for example with a quantum computer, and `defaultMessagingSecretStrategy` chooses it for an unconstrained message to a recipient who has registered a post-quantum public key, when there is no post-quantum handshake to reuse and the recipient tsk is not available. An unconstrained message therefore does not reuse a handshake that is not post-quantum once the recipient registers a key: the next one establishes a post-quantum handshake, which later unconstrained messages reuse. It reveals what a `new-non-interactive-handshake` reveals, except that it shows the handshake is post-quantum. It can only be used for unconstrained delivery to a recipient for whom `MessagingSecretStrategyRequest.recipientHasPostQuantumPublicKey` is set. The default still chooses `new-non-interactive-handshake` for constrained delivery and for recipients without a post-quantum public key. A wallet that asks the user before delivering a message that is not post-quantum does so in the new `authorizeClassicalDelivery` hook. An exhaustive switch over `MessagingSecretStrategy` must handle `new-post-quantum-non-interactive-handshake`.
- **Contracts compiled against Aztec.nr prior to 6.3 get an address-derived secret or a non-interactive handshake where the `recipient-tsk` messaging secret strategy is resolved**, since they cannot use it, whether the default strategy or a `resolveMessagingSecretStrategy` hook chose it. Their unconstrained self-sends use an address-derived secret. Their other sends to local accounts in scope, constrained self-sends included, establish a handshake with the recipient, and PXE logs a warning to recompile the contract.
- **`MessagingSecret.computeAddressDerived`, `computeFromArbitrarySecret` and `computeFromRecipientTsk`, in `@aztec-labs/stdlib/logs`, return the messaging secrets of contracts compiled with this version's Aztec.nr**, which derive from the kind of secret they are (`MessagingSecretKind`) with the new `computeMessagingSecret`. The new `computeAddressDerivedPreMessagingSecret` and `computeArbitrarySecretPreMessagingSecret` return the secrets they derive from, which are the messaging secrets of contracts compiled against an earlier Aztec.nr, and `computeRecipientTskPreMessagingSecret` the one `computeFromRecipientTsk` derives from.

- **An interactive handshake is established with a shared secret that the recipient signs, and the response to its request includes a message from which the recipient discovers the handshake**, both of which a wallet that serves these requests must provide. The request no longer carries an ephemeral key: its payload is the recipient's address, the chain id and the version. The wallet returns the handshake's shared secret, a field it agrees on with the sender's wallet however they choose. Whoever knows the shared secret can compute the handshake's messaging secrets, so it must be unpredictable, and the channel that carries the response to the sender's PXE must keep it confidential. A shared secret can be used for a single handshake with each recipient: a transaction that stores one again is rejected. The response's fields are the recipient's public keys, the partial address, the message-signing public key's x-coordinate and the sign of its y-coordinate, the shared secret, the new message (its expiration timestamp, raw tag, salt and ciphertext) and the signature. The signed message's fields are the chain id, the version, the registry's address, the shared secret and the new message. The sender's transaction expires by the message's expiration timestamp. The wallet no longer needs to register the handshake as a messaging secret source, as the recipient's PXE discovers it from that message.

  ```diff
  - const [recipient, chainId, version, ephPkX] = request.payload;
  + const [recipient, chainId, version] = request.payload;
  + const sharedSecret = Fr.random();
  + const { index, expirationTimestamp } = await pxe.reserveTaggingIndex({ recipient, contractAddress: registry.address });
  + const { result: interactiveHandshakeMessage } = await registry.methods
  +   .create_interactive_handshake_message(recipient, sharedSecret, index, expirationTimestamp)
  +   .simulate({ from: recipient });
  + const interactiveHandshakeMessageFields = [
  +   interactiveHandshakeMessage.expiration_timestamp,
  +   interactiveHandshakeMessage.raw_tag,
  +   interactiveHandshakeMessage.salt,
  +   ...interactiveHandshakeMessage.ciphertext,
  + ].map(field => new Fr(field));
    const message = await poseidon2HashWithSeparator(
  -   [chainId, version, registry.address, ephPkX],
  +   [chainId, version, registry.address, sharedSecret, ...interactiveHandshakeMessageFields],
      DomainSeparator.INTERACTIVE_HANDSHAKE_SIGNATURE,
    );
    const signature = await new Schnorr().constructSignature(message, masterMessageSigningSecretKey);
    const response = [
      ...publicKeys.toFields(),
      partialAddress,
      mspkX,
      new Fr(mspkYIsPositive),
  +   sharedSecret,
  +   ...interactiveHandshakeMessageFields,
      ...signatureFields,
    ];
  ```

- **The `resolveMessagingSecretStrategy` hook also decides whether a message reuses a handshake its sender has established with the recipient.** The PXE used to reuse that handshake without calling the hook. It now calls the hook for every message whose contract does not choose the derivation, reports a handshake that supports the message's delivery mode (if any: the newest post-quantum one, or the newest if none is post-quantum) in the new `MessagingSecretStrategyRequest.existingHandshake` field, and reuses it only for the new `existing-handshake` strategy. `existingHandshake.postQuantum` tells whether the handshake stays private from someone able to break elliptic curve keys, for example with a quantum computer: a post-quantum non-interactive handshake does, as does an interactive one, provided that the wallets agreed on its shared secret over a post-quantum channel, and a non-interactive handshake that is not post-quantum does not. A wallet told of a handshake that is not post-quantum can establish a `new-interactive-handshake`, which later messages are told of instead. `non-interactive-handshake` and `interactive-handshake` are renamed `new-non-interactive-handshake` and `new-interactive-handshake`, since they now establish a new handshake even when one exists. Contracts compiled against an earlier Aztec.nr still reuse the handshake without calling the hook. The new `MessagingSecretStrategyRequest.recipientHasPostQuantumPublicKey` field reports whether the recipient has registered a post-quantum public key. `defaultMessagingSecretStrategy` takes the whole request and returns a promise. If `recipient-tsk` is available, it chooses that. If not, and there is a post-quantum handshake, it reuses it. If there is none and `new-post-quantum-non-interactive-handshake` is available, it chooses that, even if there is a handshake that is not post-quantum. In any other case, it reuses an existing handshake, or chooses `new-non-interactive-handshake` if there is none. The new `isMessagingSecretStrategyAvailable` tells which strategies a message can use, and `firstAvailableMessagingSecretStrategy` picks the first of a list that it can. Code that builds a `MessagingSecretStrategyRequest` must set `existingHandshake` and `recipientHasPostQuantumPublicKey`, and an exhaustive switch over `MessagingSecretStrategy` must handle `existing-handshake`. To keep reusing handshakes, prefer the existing one:

  ```diff
  - resolveMessagingSecretStrategy: () => Promise.resolve({ type: 'non-interactive-handshake' }),
  + resolveMessagingSecretStrategy: request =>
  +   firstAvailableMessagingSecretStrategy(request, [
  +     { type: 'existing-handshake' },
  +     { type: 'new-non-interactive-handshake' },
  +   ]),
  ```

- **The `resolveTaggingSecretStrategy` hook is renamed `resolveMessagingSecretStrategy`** ([#646](https://github.com/aztec-labs-eng/aztec-node/pull/646)). The PXE no longer reads the old key. TypeScript rejects it in an object literal passed as `PXECreationOptions.hooks`, and in a hooks object that sets no other hook. A hooks object built elsewhere that also sets another hook still type-checks: the hook under the old key is ignored, and the PXE applies `defaultMessagingSecretStrategy` to every message instead.

  ```diff
   hooks: {
  -  resolveTaggingSecretStrategy: async (request) => policy(request),
  +  resolveMessagingSecretStrategy: async (request) => policy(request),
   },
  ```

- **Unconstrained sends to local accounts in scope default to the `recipient-tsk` strategy, self-sends included** ([#642](https://github.com/aztec-labs-eng/aztec-node/pull/642)). A local account is one whose keys the PXE holds. Self-sends used an address-derived secret, and sends to other local accounts a non-interactive handshake. A PXE on an earlier version does not find messages tagged this way. `MessagingSecretStrategyRequest` has a new required `recipientTskAvailable` field, which `defaultMessagingSecretStrategy` takes in place of `sender` and `recipient`. A hook that passes it the whole request needs no change, and code that builds its argument must pass `recipientTskAvailable`. An exhaustive switch over `MessagingSecretStrategy` must handle the new variant.

  ```diff
  - defaultMessagingSecretStrategy({ sender, recipient, deliveryMode });
  + defaultMessagingSecretStrategy({ deliveryMode, recipientTskAvailable });
  ```

#### Deprecations

- **`getCliPXEOptions` is deprecated.** It still works. `getPXEConfig` returns the same configuration except for `nodeUrl`, which is the value of the `AZTEC_NODE_URL` environment variable.
- **`MessagingSecret.computeFromHandshakeSecret`, in `@aztec-labs/stdlib/logs`, is deprecated.** It derives the secret of a handshake registered with the deprecated `handshake` kind of `MessagingSecretSource`, which only contracts compiled against an earlier Aztec.nr tag messages with.
- **The `handshake` kind of `MessagingSecretSource` is deprecated.** Recipients discover the handshakes of the standard handshake registry on their own, interactive ones included, so it is only needed for the interactive handshakes of an earlier registry.
- **`AuthorizationResponse` replaces `UtilityCallAuthorizationResponse`.** The old name still works and is deprecated.
- **Tagging secrets are renamed messaging secrets** ([#646](https://github.com/aztec-labs-eng/aztec-node/pull/646)). The old names still work and are deprecated. On the PXE, `registerMessagingSecretSource`, `getMessagingSecretSources` and `removeMessagingSecretSource` replace `registerTaggingSecretSource`, `getTaggingSecretSources` and `removeTaggingSecretSource`, and the `MessagingSecretSource` and `RegisteredMessagingSecretSource` types replace `TaggingSecretSource` and `RegisteredTaggingSecretSource`. In `@aztec-labs/pxe/config`, `MessagingSecretStrategy`, `MessagingSecretStrategyRequest`, `ResolveMessagingSecretStrategy` and `defaultMessagingSecretStrategy` replace `TaggingSecretStrategy`, `TaggingSecretStrategyRequest`, `ResolveTaggingSecretStrategy` and `defaultTaggingSecretStrategy`. In `@aztec-labs/stdlib/logs`, `MessagingSecret`, `MessagingSecretSchema` and `messagingSecretFromString` replace `AppTaggingSecret`, `AppTaggingSecretSchema` and `appTaggingSecretFromString`, and `computeAddressDerivedSharedSecretPoint` replaces `computeSharedTaggingSecret`.

#### Fixes

- **The PXE no longer misses a reorg when its node contradicts itself while catching up.** The node could report an earlier block as its latest and still return the PXE's latest block, for example because it synced that block between the two requests, or because its URL is load-balanced across several nodes. The PXE then moved back to the earlier block without deleting what it had stored from later ones. If a reorg then replaced those later blocks, their notes and events stayed in the PXE's store for good, so a balance could include notes that no longer existed. The PXE now stays at its latest block when this happens, and checks again the next time it syncs. If the URL is load-balanced across several nodes, a call can fail in the meantime if it reaches a node that does not have that block yet.
- **The PXE no longer deletes finalized notes and events when its node is behind.** When the node's latest block was below the PXE's finalized block, for example because the node had stalled or was syncing again, the PXE moved back to the node's latest block and deleted the notes and events it had stored from later blocks, finalized ones included. It could then skip the messages of those finalized blocks once the node caught up, so a balance could stay too low. The PXE now keeps its data and stays at its latest block until the node catches up, and its finalized block never moves back. Calls that query the node at the PXE's latest block fail in the meantime.
- **Constrained message delivery no longer waits for finalization.** Once a sequence of constrained messages ran 84 messages past its last finalized one, the sender's PXE refused to prove the next transaction that extended it, with `Tagging window length 84 is configured too low`, until finalization caught up. The recipient's PXE likewise found the messages past that point only after finalization caught up. Both now follow a constrained sequence to its end, however far it runs past finalization. Unconstrained delivery keeps the limit.
- **A browser PXE store survives a failed open**. When an open could not acquire the store's files, for example because a terminated worker was still releasing them, SQLite deleted the store's file pool unless one of its files was still held, and the next open started an empty store without an error. A failed open now leaves the store's files in place.
- **Chonk proving no longer shares a Barretenberg instance with hashing.** A failed proof discards its proving instance so the next proof can start fresh. Stopping a PXE releases the proving instance it owns; caller-supplied provers remain the caller's responsibility.
- **The PXE syncs a contract once per account when its scopes name an account twice**. Any PXE call with a repeated scope started two syncs of the contract for that account and waited for only one. `BaseWallet` deduplicates the scopes of transactions but passes those of `executeUtility` and `getPrivateEvents` on unchanged, so a utility function's `simulate({ from: alice, additionalScopes: [alice] })` was enough. If the other sync failed, or was still writing when the call returned, its error went unhandled, which ends a Node process. A failing sync also reached the caller as an `AggregateError` (`2 of 2 concurrent operations failed`) instead of its own error.
- **The PXE only gives a contract the public keys of accounts in the execution's scopes**, both on their own and as part of a contract instance. It used to return the public keys and partial address of any registered account, so a contract could test any number of addresses in a single call to find out which of them were registered in the same PXE. It now answers as if an account outside the scopes were not registered, as it does when a contract requests an account's secret keys. A contract can still read its own instance, and those of contracts that are not accounts registered in the PXE. An app that needs the public keys or the instance of another of the wallet's accounts has to request it in `additionalScopes`.
- **A contract can no longer store events of another contract in the PXE, nor notes or events under an account outside the execution's scopes**. The PXE now fails such an execution, as it does for capsules and facts. Neither was unsafe, but nothing needed them. Contracts that leave message processing to Aztec.nr need no change.
- **A contract can no longer store notes of another contract in the PXE** ([#743](https://github.com/aztec-labs-eng/aztec-node/pull/743)). A contract processing messages could submit notes under any contract address, with an owner, content and nullifier of its choosing, so a malicious contract could add fake notes to another contract's balances. The PXE now rejects a note whose contract address is not the executing contract's, which fails the execution. Contracts built with Aztec.nr only submit their own notes and need no change.

### Aztec.js

#### New features

- **Relay quotes use separate execution and settlement priority fees.** The SDK uses the median of the 25th-percentile tips from eight recent Ethereum blocks for execution, with the RPC suggestion as a minimum. Pass `priorityFee: { percentile, blockCount }` to `RelayClient.create` or a quote or request builder to override either setting. If you construct a `RelayMarket` yourself, supply both `priorityFee` for execution and `settlementPriorityFee` for settlement and collection.
- **`getSuggestedRelayPrices` of an Aztec node tells what the price of a relay request depends on**, also if the node has no relayer: the base fee, both priority fees, the execution settings (`priorityFeeSettings`) and a low base fee of the last day, in wei per gas, and the price of AZTEC in ETH with 12 decimals. It also says which L1 block they are of and when the node read it, which can be up to 120 seconds ago if its L1 RPC does not answer. The low base fee is `null` if the node does not know it. Classes that implement `AztecNode` have to add the method.
- **`@aztec-labs/relay-client` funds an app on the relay contracts, quotes and sends its requests, and tells how they are.** `RelayClient.create` finds the deployment of a release and checks that the node, the L1 client, the wallet and the compiled ledger are of it. `fundApp` deposits AZTEC and delivers it, and `resumeFunding` goes on after a failure without depositing twice. `quoteExecution` tells what a call would cost before there is a request, and which limits of the app that is above. `buildVanillaRequest` offers what the current L1 prices suggest, with a tip for 1.25 times what relayers expect the settlement to cost, and fails over a maximum cost or a limit of the app, `sendRequest` first checks that the function of the app makes that same request, and `waitForExecution` and `getRequestStatus` follow it. It works in browsers. The guide for app developers, in `yarn-project/relayer/docs`, uses it.
- **`RelayClient` also recovers what the requests of an app did not use, and finalizes its withdrawals.** `recoverFunds` settles the requests that can be, sends to L2 what the vault owes the app and delivers it, and `settle` and `recoverCredits` do one part. They skip what is done, tell how each request is, and can be called again after any failure without paying anything twice. A dry run tells what would come back and what it costs in ETH. `finalizeWithdrawal` sends the L1 call that pays a withdrawal.
- **`@aztec-labs/relay-lib` supports atomic execution and settlement of proven requests.** Use `encodeExecuteAndSettleCalldata` with the request’s payment witness. An atomic execution leaves no stored receipt. `getRequestStatus` reads the vault event to recover the payment and reports execution as unknown when the payment was consumed and its history is unavailable.
- **`@aztec-labs/relay-lib/client` reads requests, balances and prices without a wallet**, with `getRequestStatus`, `findRequestById`, `findRequestsByTxHash`, `readAppBalance` and `readRelayMarket`, which takes the prices from the node if it knows them. In `@aztec-labs/relay-lib`, `quoteExecution` turns the prices into an offer and its cost before there is a request, `suggestOffer` and `computeRequestCosts` do it for a request, `parseRelayRequestDraft` reads the record of a request whose transaction hash is not known yet, and `serializeRelayDepositRecord` saves a deposit.
- **`@aztec-labs/relay-lib` builds requests by which a contract pays a relayer for an L1 call, such as finishing a withdrawal, from its balance in the relay ledger.** There is a builder for each kind of request, which rejects what the ledger would not accept and what no relayer would execute. `computeMaxCost`, `computeExpectedGasPayment` and `computeCost` tell what a request can cost and what it did. An app gets back what it does not spend once someone settles the request, which relayers have no reason to do if it expired: save a record of each with `createRelayRequestRecord` and `serializeRelayRequestRecord` before sending its transaction, which is enough to settle it with `buildSettlementItem`, or to request the same exit again with `buildRetryRequest`. The package makes no network requests, and works in browsers. Its README has the steps.
- **`getRelayDeployment` in `@aztec-labs/relay-lib` tells where the relay contracts of a rollup are**, and has all that a wallet needs to register the ledger. It takes the L1 chain, the exact address and version of the rollup, and the release of the contracts, and fails instead of guessing if it does not know them or if there are several. `getRelayDeployments` also returns the older ones, where balances stay. Noir contracts have the same addresses in the module `deployments` of `relay_request_lib`. There are no deployments yet, so both are empty.
- **`getWithdrawalStatus`, in the new entry point `@aztec-labs/relay-lib/client`, tells how a withdrawal from the relay ledger is, and gives the L1 call that finalizes it.** An app that withdraws its whole balance cannot pay a relayer, but any account can send that call and pay its gas. Save a record of each withdrawal with `createRelayWithdrawalRecord` and `serializeRelayWithdrawalRecord` until the L1 block that finalized it is final: it has the app, the salt, the amount, the recipient, the L2 transaction and the exact deployment. The function takes a viem client and an Aztec node, and needs no relayer.
- **Utility functions take and return plain arrays in place of ephemeral arrays.** `contract.methods.f([1n, 2n])` passes an array to a utility function that takes an `EphemeralArray`, and `simulate` returns each `EphemeralArray` the function returns as an array, the way it returns an `Option` as a value or `undefined`. Generated contract interfaces type these parameters as arrays. Functions can also take tuples, which are passed as arrays of their members.
- **`SetPublicAuthwitContractInteraction.create`, `lookupValidity` and `RegisterPostQuantumPublicKeyInteraction` accept the address of the registry to use**, as an optional last argument. A contract checks public authwits, and reads post-quantum public keys, in the version of the standard contract that its release of Aztec.nr uses, such as `StandardContractAddress.AuthRegistry['6.0.0']`, so an app acting for a contract compiled with an earlier release passes that version. They use the version that contracts compiled with the same release use if none is passed.

#### Breaking changes

- **The handshake registry's `get_non_interactive_handshakes` is renamed `get_incoming_handshakes`, and returns an array of every handshake discovered for a recipient**, without a page offset. Its new `get_outgoing_handshakes` also returns an array, of every handshake of a sender with a recipient. See the Aztec.nr entries for what each handshake holds.

  ```diff
  - const { result: page } = await registry.methods.get_non_interactive_handshakes(recipient, 0).simulate({ from: recipient });
  - const handshake = page.items.storage[0];
  + const { result: handshakes } = await registry.methods.get_incoming_handshakes(recipient).simulate({ from: recipient });
  + const handshake = handshakes[0];
  ```

- **`AccountManager.getPublicKeysHash` is removed**, since nothing used it. It was protected, so this only affects subclasses, which can call `this.getPublicKeys().hash()` instead.
- **`offchain_receive` takes a message's `payload` instead of its `ciphertext`** in contracts compiled with this version's Aztec.nr. The payload grows from 15 to 55 fields, so transports need room for about 1.8 kB per message instead of 480 bytes.

  ```diff
   await contract.methods
     .offchain_receive([
       {
  -      ciphertext: message.payload,
  +      payload: message.payload,
         recipient: message.recipient,
         tx_hash: txHash.hash,
         anchor_block_timestamp: message.anchorBlockTimestamp,
       },
     ])
     .simulate({ from: message.recipient });
  ```

#### Deprecations

- **`generatePublicKey` and `EventSelectorLike` are deprecated.** They still work. Use `derivePublicKeyFromSecretKey`, from `@aztec-labs/stdlib/keys`, and `FieldLike | EventSelector` instead.

#### Fixes

### CLI

#### New features

- **`aztec relay-contracts` deploys the contracts by which L2 contracts pay for L1 calls, and checks deployments.** `prepare` computes the addresses and saves them in a manifest, with the factory to use: `production`, or `development` for tests. `deploy`, `deploy-forwarder`, `deploy-guard` and `deploy-ledger` deploy the contracts on both chains and can be run again after a failure, and `verify` checks a deployment from its manifest or from the address of its vault. `verify` only reads, so anyone can use it before depositing funds. The README of `l1-contracts` has the steps.
- **`aztec relay` funds the balance with which an app pays relayers, and recovers what its requests did not use.** `fund` deposits AZTEC and delivers it, saves it in a file before sending it, and goes on with a deposit from that file or from its transaction hash. `balance` and `status` only read, and `recover-credits`, `settle` and `recover-funds` bring back what is left. Amounts are in AZTEC, `--dry-run` needs no key and sends nothing, and `--json` and the exit codes in the help are for scripts.
- **`aztec relay-withdrawals` finalizes on L1 what an app withdrew from the relay ledger.** `status` tells if the withdrawal waits, is ready or is finalized, `prepare` prints the call for any account to sign, and `finalize` simulates it and sends it once. They take the file of `serializeRelayWithdrawalRecord`, or each value with the manifest or the vault of the deployment, and only need an Aztec node and an Ethereum RPC. The help lists the exit codes for scripts.
- **`aztec-wallet` passes a JSON array to a utility function that takes an `EphemeralArray`.** `aztec-wallet simulate f --args '[1, 2, 3]'` passes the array to `f(values: EphemeralArray<Field>)`, and each element is parsed as the array's element type, so an array of structs takes JSON objects. Values inside an array or struct argument can now be arrays or structs too, such as `'[[1, 2], [3, 4]]'` for a `[[Field; 2]; 2]`: they failed to parse before.

#### Breaking changes

- **`aztec-wallet` refers to standard contracts by versioned aliases, such as `contracts:AuthRegistryV6_0_0`.** An alias names the first stable release that shipped that version of the contract, and refers to the same address in every later release. Contracts compiled with different Aztec.nr releases can use different versions, and all of them can be referred to. A plain alias, such as `contracts:AuthRegistry`, now fails with the versions to choose from, including in wallets where an earlier CLI stored it. An alias with one of those names that you gave to a contract of your own still works.

  ```diff
  - aztec-wallet simulate get_non_interactive_handshakes -ca contracts:HandshakeRegistry --args accounts:alice 0 -f alice
  + aztec-wallet simulate get_non_interactive_handshakes -ca contracts:HandshakeRegistryV6_0_0 --args accounts:alice 0 -f alice
  ```

#### Deprecations

#### Fixes

- **`aztec-wallet` accepts `true` and `false` inside an array argument, and struct fields set to `0` or `false`.** `--args '[true, false]'` failed with an invalid boolean value, and a struct field set to `0` or `false` was reported as missing.
- **`aztec test` no longer leaves databases in the temporary directory**. Every Noir test that used the TXE left a few dozen KB behind, and each run at least another 1.5 MB per worker thread, so repeated runs grew it by gigabytes. The TXE now deletes them, including those of tests still running when it is stopped.

## 6.2.0

### Aztec.js

#### New features

- **`EthCheatCodes.mineUntilFinalized` mines L1 blocks until a block is final** ([#768](https://github.com/aztec-labs-eng/aztec-node/pull/768)). `cheatCodes.eth.mineUntilFinalized(blockNumber)` mines blocks on anvil until the block that anvil reports as finalized is at or after `blockNumber`. An optional second argument sets the largest number of blocks to mine.

### CLI

#### Fixes

- **A wallet can send a transaction right after a time warp of 24 hours on the local network** ([#769](https://github.com/aztec-labs-eng/aztec-node/pull/769)). On a network started with `aztec start --local-network`, after `warpL2TimeAtLeastTo` or `warpL2TimeAtLeastBy` moved the time by 24 hours or more, the first transaction of each wallet failed with `Highest aged index (57) must not exceed highest finalized index (49)` until about 32 more blocks were mined. The warp now also makes the earlier blocks final, so a test needs no extra blocks after it.

- **`aztec-wallet` runs from the `azteclabs/aztec` image** ([#763](https://github.com/aztec-labs-eng/aztec-node/pull/763)). The image shipped the wallet's code without its `inquirer` dependency, so `node /usr/src/yarn-project/cli-wallet/dest/bin/index.js` failed with `ERR_MODULE_NOT_FOUND: Cannot find package 'inquirer'` before running any command. Every image up to this one is affected. The wallet installed from npm as `@aztec-labs/cli-wallet` was not.

## 6.1.0

### Aztec.nr

#### New features

- **`get_tx_effects_with_block` returns each settled transaction's effects with the block that included it** ([#550](https://github.com/aztec-labs-eng/aztec-node/pull/550)). A contract that calls it needs a PXE on oracle interface 33.1 or later.

- **`NoteValidationRequest` is public** ([#535](https://github.com/aztec-labs-eng/aztec-node/pull/535)), exported from `aztec::messages::processing` with `owner()`, `storage_slot()`, `packed_note()` and `tx_hash()` accessors.

#### Breaking changes

- **In Noir tests, unconstrained messages between `TestEnvironment` accounts follow the PXE's new default tagging** ([#608](https://github.com/aztec-labs-eng/aztec-node/pull/608)). A message from one account to another now establishes a non-interactive handshake instead of using an address-derived secret, unless a strategy is set with `with_default_tag_secret_strategy`. A strategy set that way now also applies to a send from an account to itself.

#### Deprecations

- **`get_app_address_derived_tagging_secret` replaces `get_app_tagging_secret`, and `compute_app_siloed_shared_secret_from_point` replaces `compute_app_siloed_shared_secret`** ([#620](https://github.com/aztec-labs-eng/aztec-node/pull/620), [#621](https://github.com/aztec-labs-eng/aztec-node/pull/621)). The old names still work and are deprecated.

### PXE

#### New features

- **`getPrivateEvents` returns each event's commitment randomness**, in `PackedPrivateEvent.randomness` ([#618](https://github.com/aztec-labs-eng/aztec-node/pull/618)). Together with the event's selector and packed content it is the preimage of the event's commitment, so a user can disclose a single private event: anyone can recompute the commitment, silo it with the contract address and find it in the nullifier tree. `BaseWallet.getPrivateEvents` is unchanged, so apps behind a wallet do not receive it.

- **The `resolveExpirationAndPadding` hook lets a wallet choose a transaction's expiration timestamp and side-effect padding** ([#601](https://github.com/aztec-labs-eng/aztec-node/pull/601)). The PXE calls it before the final reset and tail kernels, and in kernelless simulation, with the anchor block's timestamp, the latest expiration the kernels allow, and how many side effects of each kind the transaction creates. The hook returns the expiration timestamp to publish and the length to pad each side-effect array to. The PXE fills the padding with random values shaped like real side effects, and rejects answers the kernels cannot publish. Simulation pads the same way, so its gas estimate includes the padding. `roundDownTxExpirationTimestamp` is exported so a hook can keep the default expiration. Without the hook, proving behaves as before.

#### Breaking changes

- **The `resolveTaggingSecretStrategy` hook also decides self-sends** ([#608](https://github.com/aztec-labs-eng/aztec-node/pull/608)). The PXE used to replace the hook's answer with an address-derived secret for unconstrained delivery to one of the wallet's own accounts. It now applies the hook's answer to every message without a registered handshake. `DEFAULT_TAGGING_SECRET_STRATEGY` is replaced by `defaultTaggingSecretStrategy`, which returns the strategy the PXE applies when no hook is configured. To keep an address-derived secret for a send from an account to itself, return `defaultTaggingSecretStrategy` for the messages your hook has no policy for:

  ```diff
   resolveTaggingSecretStrategy: async (request) =>
     knownContacts.has(request.recipient.toString())
       ? { type: 'address-derived' }
  -    : { type: 'non-interactive-handshake' },
  +    : defaultTaggingSecretStrategy(request),
  ```

- **`generateSimulatedProvingResult` takes the transaction's max expiration timestamp and an options object** ([#600](https://github.com/aztec-labs-eng/aztec-node/pull/600), [#601](https://github.com/aztec-labs-eng/aztec-node/pull/601)). Its fourth argument, in `@aztec-labs/pxe/simulator`, is the latest expiration timestamp the transaction may publish. For a transaction that may be sent, compute it with `computeSimulatedMaxExpirationTimestamp`, so the simulated expiration matches the proven one. The optional settings follow in an options object, which also accepts the wallet's `resolveExpirationAndPadding` hook.

  ```diff
  - await generateSimulatedProvingResult(result, getFunctionName, node, minRevertibleSideEffectCounter);
  + await generateSimulatedProvingResult(
  +   result,
  +   getFunctionName,
  +   node,
  +   await computeSimulatedMaxExpirationTimestamp(result, node),
  +   { minRevertibleSideEffectCounterOverride: minRevertibleSideEffectCounter },
  + );
  ```

#### Deprecations

- **`computeAppSiloedSharedSecretFromPoint` replaces `appSiloEcdhSharedSecretPoint`** in `@aztec-labs/stdlib/logs` ([#620](https://github.com/aztec-labs-eng/aztec-node/pull/620)). The old name still works and is deprecated.

#### Fixes

- **Errors in PXE logs keep their message and stack** ([#599](https://github.com/aztec-labs-eng/aztec-node/pull/599)). They were logged as `{}`.

- **Kernelless simulation reports the expiration timestamp the proven transaction publishes** ([#600](https://github.com/aztec-labs-eng/aztec-node/pull/600)). It skipped the cap at each called contract's class id update horizon and the PXE's rounding, so a simulated transaction could expire an hour later than the same transaction once proven.

- **A browser PXE store survives a reload during a commit** ([#578](https://github.com/aztec-labs-eng/aztec-node/pull/578)). A worker killed mid-commit left a journal SQLite never rolled back, and the next open failed with `SQLITE_CORRUPT`. The bundled sqlite3mc is now 2.6.1, on SQLite 3.54.0.

- **A browser PXE store survives a page navigation during its first open** ([#551](https://github.com/aztec-labs-eng/aztec-node/pull/551)). Such an open left the store's file pool short, and every later open failed with `SQLITE_CANTOPEN` until the site's data was cleared.

### Aztec.js

#### New features

- **`getAllPublicEvents` returns every public event that matches a filter, oldest first** ([#624](https://github.com/aztec-labs-eng/aztec-node/pull/624)), from `@aztec-labs/aztec.js/events`. The filter is either a block range, whose `fromBlock` is required, or a `txHash`. Every page the read fetches comes from the fork of its `referenceBlock`, which defaults to the node's latest block when the read starts: the read throws if that block leaves the chain, and returns no events after it. One call can make many requests to the node and holds every event in memory, so split long ranges.

#### Breaking changes

- **The packages require Node.js 24** ([#673](https://github.com/aztec-labs-eng/aztec-node/pull/673)). Every package's `engines.node` is now `>=24`, up from `>=20.16`.

- **An app on this version cannot parse `simulateTx` results that carry tagged logs from a wallet on an earlier version** ([#620](https://github.com/aztec-labs-eng/aztec-node/pull/620)). The `AppTaggingSecret` in those results now requires a `deliveryMode` field, which earlier versions write as `kind`.

- **`L1RollupConstants` no longer has `rollupManaLimit`** ([#546](https://github.com/aztec-labs-eng/aztec-node/pull/546)). Governance can raise the limit on L1 at any time, so read it with `RollupContract.getManaLimit()`. The node's `getL1Constants` still returns the field, filled with the live value, but it is deprecated and no longer part of the response type.

#### Deprecations

- **`getPublicEvents` is deprecated in favour of `getAllPublicEvents`** ([#624](https://github.com/aztec-labs-eng/aztec-node/pull/624)). It returns a single page of events, so a caller that reads only `events` misses the rest. `GetPublicEventsResult`, `PublicEventFilter`, `PublicEventFilterSchema` and `EventCursor` are deprecated with it. All of them keep working.

#### Fixes

- **An ephemeral browser `EmbeddedWallet` keeps its PXE data in memory** ([#571](https://github.com/aztec-labs-eng/aztec-node/pull/571)). `EmbeddedWallet.create(node, { ephemeral: true })` persisted its PXE store in the browser, so a second ephemeral wallet on the same page failed with `SQLite-OPFS pool ... is already in use by another store instance`.

### CLI

#### Fixes

- **`aztec test` no longer crashes on a slow reader or hangs when the TXE dies** ([#592](https://github.com/aztec-labs-eng/aztec-node/pull/592)). When its output went to a pipe that filled up, nargo exited with code 101. It now also fails up front when port 8081 is taken, and reports the TXE's exit status if the TXE dies before it starts listening.
