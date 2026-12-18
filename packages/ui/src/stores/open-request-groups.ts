import { reactive } from 'vue';

// Groups of handled request cards the reader opened, by the id of a card in each. Kept while the page
// stays loaded, so going to another fork and back keeps them open; a reload closes them all.
export const openRequestGroups = reactive(new Set<string>());
