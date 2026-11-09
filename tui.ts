// Entry point used when the plugin is loaded from a local directory by opencode 2.x
// before 2.2, which looks for `<dir>/tui.*`. Since 2.2, the `./tui` export of
// package.json is resolved first (it points to src/tui.tsx).
export { default } from "./src/tui.tsx"
