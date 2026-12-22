# Tests

This folder holds browser-flow definitions and verification scenarios.

Each `*.json` file can define:

- `goal`: optional run goal override
- `browserActions`: required ordered browser flow
- `regressionChecks`: pages that must still work after a fix, each with a path and a text to look for

Example:

```json
{
  "goal": "Open the account menu and verify the profile page loads",
  "browserActions": [
    { "kind": "goto", "target": "/" },
    { "kind": "click", "target": "role:button:Account" },
    { "kind": "click", "target": "text:Profile" },
    { "kind": "wait_for_url", "target": "profile" }
  ],
  "regressionChecks": [
    { "path": "/", "expectText": "Account" },
    { "path": "/profile", "expectText": "Profile" }
  ]
}
```

When you launch `reform` from a project directory, its page lists these tests by
their goal, and a click runs one. `reform --test <id>` starts with one straight
away. The id is the file name without `.json`. Other JSON files in the folder
are left out.
