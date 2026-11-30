//! The identity resolver (ORY-110). Stub: built next.
use crate::store::Store;
use crate::tools::Tool;
use std::sync::Arc;

pub fn tools(_: Store) -> Vec<Arc<dyn Tool>> {
    vec![]
}
