use crate::request::sha256_words;
use aztec::protocol::{
    address::{AztecAddress, EthAddress},
    hash::{compute_l2_to_l1_message_hash, sha256_to_field},
    messaging::l2_to_l1_message::L2ToL1Message,
    traits::ToField,
};
use std::static_assert;

/// A call with no arguments for the relayer to resolve.
pub global VANILLA_PAYLOAD_TYPE: u32 = 0x00000001;
/// An Oxide withdrawal, finalized with a signature from the fleet whose URL is the handler data.
pub global OXIDE_WITHDRAWAL_PAYLOAD_TYPE: u32 = 0x00010001;
/// Arguments resolved by a view call to the L1 contract whose 20-byte address is the handler data.
pub global L1_RESOLVER_PAYLOAD_TYPE: u32 = 0x00020001;
/// Arguments resolved by a POST to the URL that is the handler data.
pub global PLAIN_HTTP_PAYLOAD_TYPE: u32 = 0x00030001;

/// The target takes the Outbox witnesses of the referenced messages. Must be set if and only if there are messages.
pub global WITNESSES_FLAG: u8 = 0x01;
/// The target takes arguments that the relayer resolves.
pub global RESOLVED_ARGS_FLAG: u8 = 0x02;
/// The executor exposes the request to the target during the call.
pub global EXPOSE_CONTEXT_FLAG: u8 = 0x04;
/// The executor verifies the request's own message to the vault before the call.
pub global REQUIRE_PROVEN_FLAG: u8 = 0x08;

/// Most messages that a request can reference, and most L2-to-L1 messages in a transaction.
pub global MAX_RELAY_MESSAGES: u32 = 8;

/// Size in fields of the smallest payload that the ledger takes. The others are its doubles, up to the largest.
pub global MIN_PAYLOAD_BUCKET: u32 = 4;
/// Size in fields of the largest payload that the ledger takes.
pub global MAX_PAYLOAD_BUCKET: u32 = 2048;

global ABI_WORD: u32 = 32;
global BYTES_PER_FIELD: u32 = 31;
global DESCRIPTOR_LEN: u32 = 30;
/// The descriptor and the lengths of the fixed arguments and of the handler data.
global HEADER_LEN: u32 = DESCRIPTOR_LEN + 4;

/// Points to an L2-to-L1 message that a request depends on.
#[derive(Eq)]
pub struct MessageReference {
    /// Leaf hash of the message, from
    /// [`compute_l2_to_l1_message_hash`](aztec::protocol::hash::compute_l2_to_l1_message_hash).
    pub hash: Field,
    /// Index among all the L2-to-L1 messages of its transaction. Required if the transaction repeats the message.
    pub index: Option<u32>,
    /// Transaction that sent the message, if it is not the one that makes the request.
    pub tx_hash: Option<Field>,
}

impl MessageReference {
    /// References a message of the transaction that makes the request, which has no other message with the same hash.
    pub fn new(hash: Field) -> Self {
        Self { hash, index: Option::none(), tx_hash: Option::none() }
    }

    /// References the message that a contract sends in the transaction that makes the request.
    ///
    /// Use [`in_tx`](Self::in_tx) for a message of an earlier transaction, and [`at_index`](Self::at_index) if the
    /// transaction repeats it. The app has to make sure that `sender` did send the message: without it nobody can
    /// execute
    /// the request.
    ///
    /// ## Arguments
    /// * `sender` - The contract that sends the message, which may not be the one that pays for the request.
    /// * `recipient` - The L1 contract that consumes it.
    /// * `rollup_version`, `l1_chain_id` - From the context, as `self.context.version()` and `self.context.chain_id()`.
    pub fn from_message(
        sender: AztecAddress,
        recipient: EthAddress,
        content: Field,
        rollup_version: Field,
        l1_chain_id: Field,
    ) -> Self {
        let message = L2ToL1Message { recipient, content }.scope(sender);
        Self::new(
            compute_l2_to_l1_message_hash(message, rollup_version, l1_chain_id),
        )
    }

    /// Returns a reference to the same message in another transaction, which has to be an earlier one.
    pub fn in_tx(self, tx_hash: Field) -> Self {
        Self { hash: self.hash, index: self.index, tx_hash: Option::some(tx_hash) }
    }

    /// Returns a reference to the message at an index among all the L2-to-L1 messages of its transaction.
    pub fn at_index(self, index: u32) -> Self {
        Self { hash: self.hash, index: Option::some(index), tx_hash: self.tx_hash }
    }

    /// Packs the hash with the index and with whether a transaction hash follows.
    fn pack(self) -> Field {
        self.hash.assert_max_bit_size::<248>();
        assert(self.hash != 0, "A message reference cannot have a zero hash");
        let index_code = self.index.map_or(0, |index| {
            assert(index < MAX_RELAY_MESSAGES, "Invalid message index");
            index as Field + 1
        });
        let has_tx_hash = self.tx_hash.is_some() as Field;
        self.hash + (index_code + has_tx_hash * 16) * 0x100000000000000000000000000000000000000000000000000000000000000
    }
}

/// The L1 call that a request asks for.
///
/// Create one with [`vanilla`](RelayPayload::vanilla), [`exit`](RelayPayload::exit),
/// [`with_resolver`](RelayPayload::with_resolver) or [`with_server`](RelayPayload::with_server). They take the
/// arguments of
/// the call that have a fixed size, encoded as ABI words of 32 bytes. For a call with other arguments, set the fields.
///
/// Neither this library nor the ledger checks that a relayer can execute the call. If none can, the funds of the
/// request are locked until its deadline.
///
/// ## Authorization
///
/// The ledger only checks the payment. An app that lets its users request calls has to build the payload in its own
/// circuit, or constrain every part of it that matters, since a relayer calls whatever `target` it names with the funds
/// of the app. A payload hash supplied by a user proves nothing about the call that it authorizes. The app also has to
/// constrain the [`RelayTerms`](crate::terms::RelayTerms), or a user can spend or lock all of its balance.
/// [`reservation`](crate::terms::RelayTerms::reservation) is the most that a request can cost.
///
/// ## Repeated calls
///
/// Nothing here stops an app from requesting the same call twice, or anyone from making the call without the request.
/// The
/// target has to reject what must not happen again. For an exit, the app has to make each message unique, and the
/// target
/// has to consume it in the call.
#[derive(Eq)]
pub struct RelayPayload<let ArgsLen: u32, let MessageCount: u32, let HandlerDataLen: u32> {
    /// The kind of handler that the payload needs, such as [`VANILLA_PAYLOAD_TYPE`].
    pub payload_type: u32,
    /// The L1 contract to call.
    pub target: EthAddress,
    /// The L1 function selector, read as a big-endian integer.
    pub selector: u32,
    /// Sum of flags, such as [`WITNESSES_FLAG`].
    pub flags: u8,
    /// ABI-encoded arguments of the call, without the ones that the executor appends.
    pub fixed_args: [u8; ArgsLen],
    /// The messages that the call depends on, in the order that the target expects.
    pub messages: [MessageReference; MessageCount],
    /// Input for the handler. Its format depends on the payload type.
    pub handler_data: [u8; HandlerDataLen],
}

impl<let ArgsLen: u32> RelayPayload<ArgsLen, 0, 0> {
    /// Describes a call that takes only the given arguments.
    ///
    /// The call can run before the transaction of the request is proven, or even if it is never included. Add
    /// [`REQUIRE_PROVEN_FLAG`] and [`EXPOSE_CONTEXT_FLAG`] to the flags for a target that has to know which app asks
    /// for it.
    ///
    /// ## Examples
    ///
    /// ```noir
    /// let args = run_id.to_be_bytes::<32>().concat((minimum as Field).to_be_bytes::<32>());
    /// let payload = RelayPayload::vanilla(target, 0xb7535bc8, args); // sweep(bytes32,uint256)
    /// ```
    pub fn vanilla(target: EthAddress, selector: u32, args: [u8; ArgsLen]) -> Self {
        assert_whole_words::<ArgsLen>();
        Self {
            payload_type: VANILLA_PAYLOAD_TYPE,
            target,
            selector,
            flags: 0,
            fixed_args: args,
            messages: [],
            handler_data: [],
        }
    }
}

impl<let ArgsLen: u32, let MessageCount: u32> RelayPayload<ArgsLen, MessageCount, 0> {
    /// Describes a call that consumes L2-to-L1 messages, whose last argument is an `OutboxWitness[]`.
    ///
    /// `args` are the arguments before that one. The executor appends the witnesses, in the order of `messages`.
    ///
    /// ## Examples
    ///
    /// ```noir
    /// self.context.message_portal(portal, content);
    /// let message = MessageReference::from_message(
    ///     self.address,
    ///     portal,
    ///     content,
    ///     self.context.version(),
    ///     self.context.chain_id(),
    /// );
    /// let payload = RelayPayload::exit(portal, FINALIZE_EXIT_SELECTOR, content.to_be_bytes::<32>(), [message]);
    /// ```
    pub fn exit(
        target: EthAddress,
        selector: u32,
        args: [u8; ArgsLen],
        messages: [MessageReference; MessageCount],
    ) -> RelayPayload<ArgsLen + 32, MessageCount, 0> {
        static_assert(MessageCount > 0, "An exit needs a message");
        RelayPayload {
            payload_type: VANILLA_PAYLOAD_TYPE,
            target,
            selector,
            flags: WITNESSES_FLAG,
            fixed_args: append_offset(args),
            messages,
            handler_data: [],
        }
    }
}

impl<let ArgsLen: u32, let MessageCount: u32> RelayPayload<ArgsLen, MessageCount, 20> {
    /// Describes a call whose last argument has bytes that a view call to the `resolver` contract on L1 returns.
    ///
    /// That argument is a `bytes`, or a `RelayInputs` with the witnesses too if there are messages. `args` are the
    /// arguments before it. The target has to validate the bytes, since the request does not commit to them.
    pub fn with_resolver(
        target: EthAddress,
        selector: u32,
        args: [u8; ArgsLen],
        messages: [MessageReference; MessageCount],
        resolver: EthAddress,
    ) -> RelayPayload<ArgsLen + 32, MessageCount, 20> {
        RelayPayload {
            payload_type: L1_RESOLVER_PAYLOAD_TYPE,
            target,
            selector,
            flags: resolved_flags::<MessageCount>(),
            fixed_args: append_offset(args),
            messages,
            handler_data: resolver.to_be_bytes(),
        }
    }
}

impl<let ArgsLen: u32, let MessageCount: u32, let UrlLen: u32> RelayPayload<ArgsLen, MessageCount, UrlLen> {
    /// Describes a call whose last argument has bytes that the server at `url` answers to a POST.
    ///
    /// That argument is a `bytes`, or a `RelayInputs` with the witnesses too if there are messages. `args` are the
    /// arguments before it. The target has to validate the bytes, since the request does not commit to them.
    ///
    /// The URL is public. Nothing here checks that relayers take it: they need an absolute HTTPS one, with a host name
    /// and the default port, and without a user or password.
    pub fn with_server(
        target: EthAddress,
        selector: u32,
        args: [u8; ArgsLen],
        messages: [MessageReference; MessageCount],
        url: [u8; UrlLen],
    ) -> RelayPayload<ArgsLen + 32, MessageCount, UrlLen> {
        RelayPayload {
            payload_type: PLAIN_HTTP_PAYLOAD_TYPE,
            target,
            selector,
            flags: resolved_flags::<MessageCount>(),
            fixed_args: append_offset(args),
            messages,
            handler_data: url,
        }
    }
}

fn assert_whole_words<let ArgsLen: u32>() {
    static_assert(
        ArgsLen % ABI_WORD == 0,
        "The arguments have to be whole ABI words of 32 bytes",
    );
}

/// Appends the ABI offset of the last argument, whose contents the executor appends right after the fixed arguments.
fn append_offset<let ArgsLen: u32>(args: [u8; ArgsLen]) -> [u8; ArgsLen + 32] {
    assert_whole_words::<ArgsLen>();
    args.concat(((ArgsLen + ABI_WORD) as Field).to_be_bytes::<32>())
}

fn resolved_flags<let MessageCount: u32>() -> u8 {
    if MessageCount == 0 {
        RESOLVED_ARGS_FLAG
    } else {
        RESOLVED_ARGS_FLAG | WITNESSES_FLAG
    }
}

impl<let ArgsLen: u32, let MessageCount: u32, let HandlerDataLen: u32> RelayPayload<ArgsLen, MessageCount, HandlerDataLen> {
    /// Computes the commitment to the payload. It covers the hash of each message, but not its index or transaction.
    pub fn hash(self) -> Field {
        sha256_words([
            self.descriptor(),
            sha256_to_field(self.fixed_args),
            sha256_words(self.messages.map(|message: MessageReference| message.hash)),
            sha256_to_field(self.handler_data),
        ])
    }

    /// Returns how many fields the payload takes before padding.
    pub fn used_fields(self) -> u32 {
        let stream_len = HEADER_LEN + ArgsLen + HandlerDataLen;
        let mut used = (stream_len + BYTES_PER_FIELD - 1) / BYTES_PER_FIELD;
        for message in self.messages {
            used += if message.tx_hash.is_some() { 2 } else { 1 };
        }
        used
    }

    /// Serializes the payload to the fields that the ledger takes.
    ///
    /// `Bucket` must be the smallest power of two that holds [`used_fields`](Self::used_fields), between
    /// [`MIN_PAYLOAD_BUCKET`] and [`MAX_PAYLOAD_BUCKET`].
    pub fn encode<let Bucket: u32>(self) -> [Field; Bucket] {
        assert(self.payload_type != 0, "Payload type cannot be zero");
        assert(MessageCount <= MAX_RELAY_MESSAGES, "Too many messages");
        assert((Bucket >= MIN_PAYLOAD_BUCKET) & (Bucket <= MAX_PAYLOAD_BUCKET), "Invalid bucket size");
        assert(Bucket & (Bucket - 1) == 0, "Invalid bucket size");
        let used = self.used_fields();
        assert(used <= Bucket, "Payload does not fit in the bucket");
        assert((Bucket == MIN_PAYLOAD_BUCKET) | (used > Bucket / 2), "Payload fits in a smaller bucket");

        let descriptor: [u8; DESCRIPTOR_LEN] = self.descriptor().to_be_bytes();
        let args_len: [u8; 2] = (ArgsLen as Field).to_be_bytes();
        let handler_data_len: [u8; 2] = (HandlerDataLen as Field).to_be_bytes();
        let stream =
            descriptor.concat(args_len).concat(handler_data_len).concat(self.fixed_args).concat(self.handler_data);

        let mut fields = [0; Bucket];
        for i in 0..stream.len() {
            fields[i / BYTES_PER_FIELD] = fields[i / BYTES_PER_FIELD] * 256 + stream[i] as Field;
        }
        let mut offset = (stream.len() + BYTES_PER_FIELD - 1) / BYTES_PER_FIELD;
        for _ in stream.len()..offset * BYTES_PER_FIELD {
            fields[offset - 1] *= 256;
        }

        for message in self.messages {
            fields[offset] = message.pack();
            offset += 1;
            if message.tx_hash.is_some() {
                fields[offset] = message.tx_hash.unwrap_unchecked();
                offset += 1;
            }
        }
        fields
    }

    /// Returns the fixed-size part of the payload as the word that its hash commits to: type (4 bytes), target (20),
    /// selector (4), flags (1) and number of messages (1).
    fn descriptor(self) -> Field {
        self.target.validate();
        (MessageCount as Field).assert_max_bit_size::<8>();
        let type_and_target =
            self.payload_type as Field * 0x10000000000000000000000000000000000000000 + self.target.to_field();
        let with_selector = type_and_target * 0x100000000 + self.selector as Field;
        (with_selector * 256 + self.flags as Field) * 256 + MessageCount as Field
    }
}
