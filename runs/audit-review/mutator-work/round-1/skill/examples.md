# Worked examples

Before:

```
Name,City,Amount
 ALICE , NEW YORK,100
  ALICE  ,  NEW YORK,100
,,
  BOB  ,  CHICAGO,111
```

After (trim, lower, dropblank, dedupe):

```
name,city,amount
alice,new york,100
bob,chicago,111
```
