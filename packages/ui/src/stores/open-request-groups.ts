import { reactive } from 'vue';

// Groups of handled request cards the reader opened, by their first card's id. Kept while the page
// stays loaded, so going to another fork and back keeps them open; a reload closes them all.
export const openRequestGroups = reactive(new Set<string>());
