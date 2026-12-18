use crate::macros::utils::{contains_ephemeral_array, ephemeral_array_element_type};
use std::meta::type_of;

/// Creates ABI structs for a function to expose its interface.
///
/// # Overview This function takes a FunctionDefinition and generates two structs:
/// 1. A parameters struct containing all the function parameters
/// 2. An ABI struct containing the parameters struct and return type (if any)
///
/// ## Example Given a function:
/// ```noir
/// fn increment(owner: AztecAddress) -> Field { ... }
/// ```
///
/// It generates:
/// ```noir
/// pub struct increment_parameters {
///     pub owner: AztecAddress
/// }
///
/// #[abi(functions)]
/// pub struct increment_abi {
///     parameters: increment_parameters,
///     return_type: Field
/// }
/// ```
///
/// ## The #[abi(functions)] Attribute
/// The `#[abi(functions)]` attribute marks this struct for inclusion in the contract ABI's `outputs.functions` array.
/// This array preserves the original function signatures, including parameters and return types, before any macro
/// transformations are applied. This preservation is crucial because macro processing alters the actual return type of
/// contract functions to `PrivateCircuitPublicInputs`, which differs from the developer's originally specified return
/// type. Our toolchain requires access to these original signatures.
pub(crate) comptime fn create_fn_abi_export(f: FunctionDefinition) -> Quoted {
    let name = f.name();
    let mut parameters = f
        .parameters()
        .map(|param| {
            let name = param.name();
            let typ = param.typ();
            quote { pub $name: $typ }
        })
        .join(quote {,});

    let parameters_struct_name = f"{name}_parameters".quoted_contents();
    let parameters = quote {
        pub struct $parameters_struct_name {
            $parameters
        }
    };

    let return_value_type = f.return_type();
    let return_type = if return_value_type != type_of(()) {
        quote { return_type: $return_value_type }
    } else {
        quote {}
    };

    let ephemeral_arrays = describe_ephemeral_arrays(f);

    let abi_struct_name = f"{name}_abi".quoted_contents();

    quote {
        $parameters

        #[abi(functions)]
        pub struct $abi_struct_name {
            parameters: $parameters_struct_name,
            $ephemeral_arrays
            $return_type
        }
    }
}

/// Returns the `ephemeral_arrays` field of `f`'s ABI struct.
///
/// Returns nothing if `f` neither takes nor returns an ephemeral array.
///
/// The artifact describes an [`EphemeralArray<T>`](crate::ephemeral::EphemeralArray) by its slot alone, without `T`.
/// This field is a tuple with an [`EphemeralArrayAbi<T>`](crate::ephemeral::EphemeralArrayAbi) for each ephemeral array
/// in `f`'s signature, in the order the artifact describes them: those in each parameter in turn and then those in the
/// return type, see [`ephemeral_arrays_in`].
comptime fn describe_ephemeral_arrays(f: FunctionDefinition) -> Quoted {
    let mut arrays = @[];
    for param in f.parameters() {
        arrays = arrays.append(ephemeral_arrays_in(param.typ(), f));
    }
    arrays = arrays.append(ephemeral_arrays_in(f.return_type(), f));

    if arrays.len() == 0 {
        quote {}
    } else {
        let descriptions = arrays
            .map(|array| {
                let element = ephemeral_array_element_type(array).unwrap();
                let description = quote { crate::ephemeral::EphemeralArrayAbi<$element> }.as_type();
                quote { $description }
            })
            .join(quote {,});
        let descriptions_tuple = quote { ($descriptions,) }.as_type();
        quote { ephemeral_arrays: $descriptions_tuple, }
    }
}

/// Returns each [`EphemeralArray`](crate::ephemeral::EphemeralArray) type in `typ`.
///
/// `typ` is a type in function `f`'s signature. The types are in the order the artifact describes them: a struct's in
/// the order it declares its fields, a tuple's in the order of its members, and a fixed-size array's once, for the type
/// of its elements.
///
/// Fails to compile if an ephemeral array's elements hold ephemeral arrays.
comptime fn ephemeral_arrays_in(typ: Type, f: FunctionDefinition) -> [Type] {
    let ephemeral_array_element = ephemeral_array_element_type(typ);
    if ephemeral_array_element.is_some() {
        if contains_ephemeral_array(ephemeral_array_element.unwrap()) {
            let fn_name = f.name();
            panic(
                f"Utility function '{fn_name}' takes or returns an ephemeral array whose elements hold ephemeral arrays. The elements of an ephemeral array in a utility function's signature cannot hold ephemeral arrays.",
            )
        }
        @[typ]
    } else if typ.as_array().is_some() {
        ephemeral_arrays_in(typ.as_array().unwrap().element_type(), f)
    } else if typ.as_tuple().is_some() {
        typ.as_tuple().unwrap().fold(@[], |arrays: [Type], member| arrays.append(ephemeral_arrays_in(member, f)))
    } else if typ.as_data_type().is_some() {
        let data_type = typ.as_data_type().unwrap();
        data_type.definition().fields(data_type.generics()).fold(@[], |arrays: [Type], field| {
            arrays.append(ephemeral_arrays_in(field.typ(), f))
        })
    } else {
        @[]
    }
}
