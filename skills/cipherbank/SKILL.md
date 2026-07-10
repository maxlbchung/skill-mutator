---
name: cipherbank
description: Recover the plaintext of a message enciphered with an unknown classical cipher by inferring the cipher from paired plaintext/ciphertext examples and inverting it.
---

# cipherbank

## Method

1. Diff the example pairs and catalogue what survives — letter identities, digits, punctuation,
   casing, word lengths, word order, spacing. Invariants narrow the cipher family fastest.
2. Families worth testing: alphabet shift, mirrored alphabet, keyed shift, coordinate/number
   encoding, character or pair reordering, word reordering, arithmetic recombination of
   character codes.
3. A rule that fits one pair is wrong. Confirm the exact rule reproduces EVERY example
   ciphertext from its plaintext before inverting anything.
4. Verify by re-enciphering your candidate plaintext with the derived rule and comparing it to
   the target ciphertext character by character; resolve every mismatch before finishing.
