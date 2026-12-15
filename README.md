# IG Saved Manager

Was trying to unsave a few big collections (but not every single post) on Instagram via Firefox, but they make it unnecessarily hard and the extensions I found were paid and Chrome-only.

Unsaves every post in the selected collections, then deletes those collections.

## Directions
1. Go to `about:debugging` → This Firefox/Zen → Load Temporary Add-on → choose `manifest.json`.
2. Reload any already-open instagram.com tab after loading the add-on, otherwise the page has no content script.
3. Select popup from extensions list and run. Can close popup while job is running, but keep Instagram tab open and machine awake.

## Caveats
Subject to break at any time, there's no documentation behind the GraphQL/API setup here and Instagram changes things pretty regularly.
