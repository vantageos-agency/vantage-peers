---
section: Fixed
---
- **The error monitor no longer splits one fault into many groups by its ids (task k17emqcgmvvyv895bfcb5qz3vs8mycqq).** A task opens at three occurrences of one key, and the key changed with a request ID on a code-less `ConvexError`, a UUID in a sentence, or the wrong id of a wrong-table error. Ids are now masked before digits, for every key built from the message text; a coded `ConvexError` keeps its code as key.
