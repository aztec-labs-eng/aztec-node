use crate::note::note_getter_options::{NoteStatus, PropertySelector, Select, Sort};
use crate::note::note_interface::NoteType;
use crate::protocol::{address::AztecAddress, traits::Packable};
use std::option::Option;

pub struct NoteViewerOptions<Note, let M: u32> {
    pub selects: BoundedVec<Option<Select>, M>,
    pub sorts: BoundedVec<Option<Sort>, M>,
    pub owner: Option<AztecAddress>,
    pub status: u8,
}

impl<Note, let M: u32> NoteViewerOptions<Note, M> {
    pub fn new() -> NoteViewerOptions<Note, M>
    where
        Note: NoteType + Packable<N = M>,
    {
        NoteViewerOptions {
            selects: BoundedVec::new(),
            sorts: BoundedVec::new(),
            owner: Option::none(),
            status: NoteStatus.ACTIVE,
        }
    }

    // This method adds a `Select` criterion to the options. It takes a field_index indicating which field to select, a
    // value representing the specific value to match in that field, and a comparator (For possible values of
    // comparators, please see the Comparator enum from note_getter_options)
    // Selectors from auto-generated `properties()` require the note's derived Packable layout. Manually defined
    // selectors work with any layout.
    pub fn select<T>(&mut self, property_selector: PropertySelector<T>, comparator: u8, value: T) -> Self
    where
        T: Packable,
    {
        self.selects.push(Option::some(Select::new(property_selector, comparator, value)));
        *self
    }

    // Selectors from auto-generated `properties()` require the note's derived Packable layout. Manually defined
    // selectors work with any layout.
    pub fn sort<T>(&mut self, property_selector: PropertySelector<T>, order: u8) -> Self
    where
        T: Packable,
    {
        self.sorts.push(Option::some(Sort::new(property_selector, order)));
        *self
    }

    // This method sets the status value, which determines whether to retrieve active or nullified notes.
    pub fn set_status(&mut self, status: u8) -> Self {
        self.status = status;
        *self
    }

    // This method sets the owner value, which determines which owner's notes to retrieve. If None, notes from all
    // owners will be retrieved.
    pub fn set_owner(&mut self, owner: AztecAddress) -> Self {
        self.owner = Option::some(owner);
        *self
    }
}
