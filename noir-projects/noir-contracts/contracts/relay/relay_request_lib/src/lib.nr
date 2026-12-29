//! Types and helpers to pay for relay requests from an L2 contract.
//!
//! A relay request pays for an L1 call, for a fast proof of the transaction that makes it, or for both. An app makes
//! one by calling the relay ledger in private, which takes the most that the request can cost from the app's balance.
//!
//! - [`request_relay`](ledger::request_relay) requests the L1 call described by a
//! [`RelayPayload`](payload::RelayPayload).
//! - [`request_proof`](ledger::request_proof) only rewards a fast proof.
//!
//! ## Examples
//!
//! ```noir
//! #[external("private")]
//! fn withdraw(amount: u128, salt: Field, deadline: u64) {
//!     // ... burns the tokens and sends the withdrawal message, with `content`, to the portal
//!     let message = MessageReference::from_message(
//!         self.address,
//!         portal,
//!         content,
//!         self.context.version(),
//!         self.context.chain_id(),
//!     );
//!     let payload = RelayPayload::exit(portal, FINALIZE_WITHDRAWAL_SELECTOR, args, [message]);
//!     // The contract sets the prices and tips: a user who chose them could spend its whole balance.
//!     let terms = withdrawal_terms(deadline);
//!     let request_id = request_relay(self.context, ledger, terms, salt, payload);
//! }
//! ```
pub mod deployments;
pub mod gas;
pub mod ledger;
pub mod payload;
pub mod request;
pub mod terms;
pub mod test;
pub mod withdrawal;
