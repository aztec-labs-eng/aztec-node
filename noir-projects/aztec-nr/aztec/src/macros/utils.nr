use crate::protocol::meta::derive_serialize;
use std::meta::{ctstring::AsCtString, type_of, unquote};

pub(crate) comptime fn is_fn_external(f: FunctionDefinition) -> bool {
    f.has_named_attribute("external")
}

pub(crate) comptime fn is_fn_internal(f: FunctionDefinition) -> bool {
    f.has_named_attribute("internal")
}

pub(crate) comptime fn is_fn_contract_library_method(f: FunctionDefinition) -> bool {
    f.has_named_attribute("contract_library_method")
}

pub(crate) comptime fn is_fn_test(f: FunctionDefinition) -> bool {
    f.has_named_attribute("test")
}

pub(crate) comptime fn is_fn_view(f: FunctionDefinition) -> bool {
    f.has_named_attribute("view")
}

pub(crate) comptime fn is_fn_only_self(f: FunctionDefinition) -> bool {
    f.has_named_attribute("only_self")
}

pub(crate) comptime fn is_fn_initializer(f: FunctionDefinition) -> bool {
    f.has_named_attribute("initializer")
}

pub(crate) comptime fn fn_has_noinitcheck(f: FunctionDefinition) -> bool {
    // #[only_self] functions automatically skip the initialization check as the check is assumed to be done by the
    // calling external function or explicitly skipped. See only_self function docs for more details.
    f.has_named_attribute("noinitcheck") | is_fn_only_self(f)
}

pub(crate) comptime fn fn_has_allow_phase_change(f: FunctionDefinition) -> bool {
    f.has_named_attribute("allow_phase_change")
}

pub(crate) comptime fn fn_has_authorize_once(f: FunctionDefinition) -> bool {
    f.has_named_attribute("authorize_once")
}

/// Whether `typ` is an [`EphemeralArray`](crate::ephemeral::EphemeralArray).
pub(crate) comptime fn is_ephemeral_array(typ: Type) -> bool {
    ephemeral_array_element_type(typ).is_some()
}

/// The type of the elements of `typ`, if it is an [`EphemeralArray`](crate::ephemeral::EphemeralArray).
pub(crate) comptime fn ephemeral_array_element_type(typ: Type) -> Option<Type> {
    typ.as_data_type().and_then(|data_type| {
        let ephemeral_array = quote { crate::ephemeral::EphemeralArray<()> }.as_type().as_data_type().unwrap();
        if data_type.definition() == ephemeral_array.definition() {
            if data_type.generics()[1] == ephemeral_array.generics()[1] {
                Option::some(data_type.generics()[0])
            } else {
                Option::none()
            }
        } else {
            Option::none()
        }
    })
}

/// Whether function `f` takes or returns an [`EphemeralArray`](crate::ephemeral::EphemeralArray), at any depth.
pub(crate) comptime fn fn_takes_or_returns_ephemeral_array(f: FunctionDefinition) -> bool {
    contains_ephemeral_array(f.return_type()) | f.parameters().any(|param| contains_ephemeral_array(param.typ()))
}

/// Whether `typ` is or holds an [`EphemeralArray`](crate::ephemeral::EphemeralArray), at any depth.
pub(crate) comptime fn contains_ephemeral_array(typ: Type) -> bool {
    if is_ephemeral_array(typ) {
        true
    } else if typ.as_array().is_some() {
        contains_ephemeral_array(typ.as_array().unwrap().element_type())
    } else if typ.as_tuple().is_some() {
        typ.as_tuple().unwrap().any(|member| contains_ephemeral_array(member))
    } else if typ.as_data_type().is_some() {
        let data_type = typ.as_data_type().unwrap();
        data_type.definition().fields(data_type.generics()).any(|field| contains_ephemeral_array(field.typ()))
    } else {
        false
    }
}

comptime fn signature_of_type(typ: Type) -> CtString {
    let ephemeral_array_element = ephemeral_array_element_type(typ);
    if ephemeral_array_element.is_some() {
        // A function's signature, from which its selector is computed, describes each parameter by its type. The type
        // of an ephemeral array is a struct that holds only its slot, which would put every ephemeral array in the
        // signature as `(Field)`: a function that takes an `EphemeralArray<Field>` would then get the same selector as
        // one of the same name that takes an `EphemeralArray<Point>`, or any one-field struct. The signature declares
        // an ephemeral array as `[T]`, an array of its elements, instead.
        let element_signature = signature_of_type(ephemeral_array_element.unwrap());
        f"[{element_signature}]".as_ctstring()
    } else if typ.is_field() {
        "Field".as_ctstring()
    } else if typ.as_integer().is_some() {
        let integer_type = typ.as_integer().unwrap();
        let bit_size = integer_type.bits();
        if integer_type.is_signed() {
            f"i{bit_size}".as_ctstring()
        } else {
            f"u{bit_size}".as_ctstring()
        }
    } else if typ.is_bool() {
        "bool".as_ctstring()
    } else if typ.as_str().is_some() {
        let str_len_typ = typ.as_str().unwrap();
        let str_len = str_len_typ.as_constant().unwrap();
        f"str<{str_len}>".as_ctstring()
    } else if typ.as_array().is_some() {
        let array_type = typ.as_array().unwrap();
        let element_type = array_type.element_type();
        let array_len = array_type.length_type();
        let array_len = if array_len.as_constant().is_some() {
            let const_len = array_len.as_constant().unwrap();
            f"{const_len}".as_ctstring()
        } else {
            // If array length is not a constant, chances are it's a numeric generic This will make the signature of a
            // type like Struct<N> be the same regardless of the value of N, but at least this fn will not crash. It is
            // up to the caller to decide whether this is acceptable.
            f"{array_len}".as_ctstring()
        };

        let element_typ_quote = signature_of_type(element_type);
        f"[{element_typ_quote};{array_len}]".as_ctstring()
    } else if typ.as_data_type().is_some() {
        let data_type = typ.as_data_type().unwrap();
        let field_signatures = data_type
            .definition()
            .fields(data_type.generics())
            .map(|field| signature_of_type(field.typ()))
            .join(",".as_ctstring());
        f"({field_signatures})".as_ctstring()
    } else if typ.as_tuple().is_some() {
        // Note that tuples are handled the same way as structs
        let types = typ.as_tuple().unwrap();
        let field_signatures = types.map(|typ: Type| signature_of_type(typ)).join(",".as_ctstring());
        f"({field_signatures})".as_ctstring()
    } else {
        panic(f"Unsupported type {typ}")
    }
}

/// Computes a function selector from a name and parameter list.
pub(crate) comptime fn compute_fn_selector(fn_name: Quoted, parameters: [(Quoted, Type)]) -> Field {
    // The function selector is computed from the function signature, which is made up of the function name and types
    // of parameters, but not including the return type. For example, given:
    //
    // fn foo(a: Field, b: AztecAddress) -> Field
    //
    // The signature will be "foo(Field,AztecAddress)".
    let args_signatures = parameters.map(|(_, typ)| signature_of_type(typ)).join(",".as_ctstring());
    let signature_quote = f"{fn_name}({args_signatures})".as_ctstring();

    let computation_quote = quote {
        crate::protocol::traits::ToField::to_field(crate::protocol::abis::function_selector::FunctionSelector::from_signature($signature_quote))
    };
    unquote!(computation_quote)
}

pub(crate) comptime fn compute_struct_selector(s: TypeDefinition, from_signature_fn: Quoted) -> Field {
    // The struct selector is computed from the type signature, similar to how one might type the constructor function.
    // For example, given:
    //
    // struct Foo {
    //   a: Field, b: AztecAddress,
    // }
    //
    // The signature will be "Foo(Field,AztecAddress)".
    let struct_name = s.name();
    let args_signatures = s
        .fields_as_written()
        .map(|field| {
            // signature_of_type can handle structs, so this supports nested structs FIXME: Field generics are not
            // handled here!
            signature_of_type(field.typ())
        })
        .join(",".as_ctstring());
    let signature_quote = f"{struct_name}({args_signatures})".as_ctstring();

    let computation_quote = quote {
        crate::protocol::traits::ToField::to_field($from_signature_fn($signature_quote))
    };
    unquote!(computation_quote)
}

pub(crate) comptime fn module_has_storage(m: Module) -> bool {
    m.structs().any(|s: TypeDefinition| s.has_named_attribute("storage") | s.has_named_attribute("storage_no_init"))
}

pub(crate) comptime fn module_has_initializer(m: Module) -> bool {
    m.functions().any(|f: FunctionDefinition| is_fn_initializer(f))
}

/// Returns the typed expression of a trait method implementation.
///
/// This helper function is preferred over directly inlining with `$typ::target_method()` in a quote, as direct
/// inlining would result in missing import warnings in the generated code (specifically, warnings that the trait
/// implementation is not in scope).
///
/// # Note A copy of this function exists in `noir-protocol-circuits/crates/types/src/meta/mod.nr`. We maintain separate
/// copies because importing it here from there would cause the `target_trait` to be interpreted in the context of the
/// protocol circuits types crate, making it impossible to compile code for traits from this crate (e.g. NoteType).
pub(crate) comptime fn get_trait_impl_method(typ: Type, target_trait: Quoted, target_method: Quoted) -> TypedExpr {
    let trait_constraint = target_trait.as_trait_constraint();
    typ.get_trait_impl(trait_constraint).expect(f"Type does not implement trait").methods().filter(|m| {
        m.name() == target_method
    })[0]
        .as_typed_expr()
}

/// Asserts that the return type of a contract function implements both `Serialize` and `Deserialize`.
/// Functions with a `()` return type are skipped since unit values are not serialized.
pub(crate) comptime fn assert_return_type_serializable(f: FunctionDefinition) {
    let return_type = f.return_type();
    if return_type != type_of(()) {
        let fn_name = f.name();
        let serialize_constraint = quote { crate::protocol::traits::Serialize }.as_trait_constraint();
        assert(
            return_type.implements(serialize_constraint),
            f"Contract function '{fn_name}' returns a value of type {return_type}, which does not implement the Serialize trait. Add #[derive(Serialize)] to {return_type}'s declaration.",
        );
        let deserialize_constraint = quote { crate::protocol::traits::Deserialize }.as_trait_constraint();
        assert(
            return_type.implements(deserialize_constraint),
            f"Contract function '{fn_name}' returns a value of type {return_type}, which does not implement the Deserialize trait. Add #[derive(Deserialize)] to {return_type}'s declaration.",
        );
    }
}

/// Asserts that all parameters of a contract function implement both `Serialize` and `Deserialize`.
///
/// A private function's parameters are bound to its caller only by `hash_args(param.serialize())`, so `Serialize` must
/// write every field: a field left out of the encoding can be set freely by the callee's prover.
pub(crate) comptime fn assert_params_serializable(f: FunctionDefinition) {
    let fn_name = f.name();

    for param in f.parameters() {
        let name = param.name();
        let param_type = param.typ();
        let serialize_constraint = quote { crate::protocol::traits::Serialize }.as_trait_constraint();
        assert(
            param_type.implements(serialize_constraint),
            f"Parameter '{name}' of contract function '{fn_name}' has type {param_type}, which does not implement the Serialize trait. Add #[derive(Serialize)] to {param_type}'s declaration.",
        );
        let deserialize_constraint = quote { crate::protocol::traits::Deserialize }.as_trait_constraint();
        assert(
            param_type.implements(deserialize_constraint),
            f"Parameter '{name}' of contract function '{fn_name}' has type {param_type}, which does not implement the Deserialize trait. Add #[derive(Deserialize)] to {param_type}'s declaration.",
        );
    }
}

/// Generates a quote that implements `Serialize` for a given struct `s`. If the struct already implements `Serialize`,
/// we return an empty quote.
pub comptime fn derive_serialize_if_not_implemented(s: TypeDefinition) -> Quoted {
    if s.as_type().implements(quote { crate::protocol::traits::Serialize }.as_trait_constraint()) {
        // We got some serialized length meaning that the struct implements `Serialize`. For this reason we return
        // an empty quote for the implementation.
        quote {}
    } else {
        // We didn't manage to get the serialized length which means the struct doesn't implement `Serialize` so we
        // derive it.
        derive_serialize(s)
    }
}
