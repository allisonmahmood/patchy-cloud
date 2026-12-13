# Owned table memory

This is generated metadata, never business rows. Edit patchy.config.ts for owned definitions, then run patchy refresh.

```json
{
  "description": "PROTOTYPE: one private aggregate, including lessons, revisions, evidence and opaque suppression ids. Never shared.",
  "columns": {
    "key": {
      "kind": "text"
    },
    "state": {
      "kind": "json"
    }
  },
  "indexes": {
    "byKey": {
      "columns": [
        "key"
      ],
      "unique": true
    }
  },
  "shared": false
}
```
