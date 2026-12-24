//! Types to pay for relay requests from an L2 contract.
//!
//! A relay request pays for an L1 call, for a fast proof of the transaction that makes it, or for both. An app makes
//! one by calling the relay ledger in private, which takes the most that the request can cost from the app's balance.
//!
//! - [`RelayTerms`](terms::RelayTerms) has the limits, prices, rewards and deadlines of a request.
//! - [`RelayPayload`](payload::RelayPayload) has the L1 call, which the app hashes and encodes in its own circuit.
//! - [`RelayRequest`](request::RelayRequest) computes the ID by which L1 knows the request.
pub mod payload;
pub mod request;
pub mod terms;
pub mod test;
