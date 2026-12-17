# Tagify design system

Tagify is a local desktop editor for inspecting music files, editing metadata, and saving reviewed changes to output copies. Keep the source library, active track, and output destination visible in the same workspace.

## References

- **Linear** sets the visual direction. Use closely spaced graphite surfaces, restrained borders, compact typography, and one lime action color.
- **Raycast** informs desktop interactions. Group commands by scope, keep row actions near their source, and make menus and dialogs operable from the keyboard. [Action Panel](https://manual.raycast.com/action-panel) · [Settings](https://manual.raycast.com/settings)
- **SoundCloud** informs music presentation. Use square embedded artwork, track titles, and artist and album information to make a track recognizable at a glance. [Track editing](https://help.soundcloud.com/hc/en-us/articles/46022345620123-Edit-and-customize-your-tracks)

The supplied directory contains the Linear reference under `DESIGN.md`. The linked public materials supply the Raycast and SoundCloud guidance for this specification. Impeccable’s Operate guidance and UI/UX Pro Max’s dense app-shell and accessibility guidance inform the layout and audit.

## Foundations

| Role | Light | Dark |
| --- | --- | --- |
| Work surface | `#ffffff` | `#111213` |
| Window chrome | `#f1f2ee` | `#151617` |
| Sidebar and headers | `#f7f8f5` | `#191b1c` |
| Border | `#e0e3dc` | `#2b2e30` |
| Enabled field border | `#858d80` | `#666e65` |
| Primary text | `#191c18` | `#eeefeb` |
| Secondary text | `#5c6258` | `#a7ada4` |
| Primary action | `#d9e829` | `#e4f222` |
| Focus ring | `#65730b` | `#d7e66b` |
| Inspected track | `#eef3d5` | `#2b321b` |

Use the platform UI sans-serif for predictable offline rendering across macOS and Windows. Use 12–13 px for table values and controls, 11 px for supporting metadata, 14 px for pane headings, and 16 px for workspace and dialog titles. Use tabular figures for counts and timing. Use the system monospace for logs, synced lyrics, and technical identifiers.

Build on a 4 px spacing grid. Standard controls and table headers are 30 px high, track rows are 40 px, and the content toolbar is at least 48 px. Use 6 px corners for inputs and buttons, 8 px for overlays, and square pane edges. Use shadows for menus, dialogs, and toasts. Hugeicons Free supplies the local stroke icons. Use 16 px for common actions and 14 px in dense UI.

## Workspace

- Keep the platform title bar and file pickers. Place the Tagify mark, library search, theme toggle, and Settings in a slim application header. The status footer reports worker readiness and version.
- Separate workspace filters and tools in the left rail. Highlight the active filter with fill, weight, and an icon. At 1040 px and below, retain labeled controls through accessible names and tooltips on the icon rail.
- In the workspace toolbar, keep import actions together, then actions for selected tracks, then clear and save. Use the sole filled action for initial import or for previewing available edits. Show the output folder in one line below the toolbar with its full path available on hover and a labeled Browse control.
- Use edge-to-edge library and inspector panes with one divider. Keep the list filter with the list, its selection count with the title, and pagination at its lower edge. Anchor Jobs, Logs, and Issues below both panes with a visible collapse control.
- Keep the existing column order, sorting, resizing, selection shortcuts, and pagination. Pin the column headers. Confine horizontal scrolling to the table and keep numeric columns aligned. Use one title line with a 28 px square cover, and show the filename in its own column. Show statuses through labels and icons. A checkbox marks a batch target. An inset outline and tint identify the track open in the inspector.
- Give the track context menu the existing Inspect, Select or Deselect, and Show in folder actions. Open it with secondary click, the Context Menu key, or Shift+F10. Arrow keys and Home/End move between items. Escape closes the menu and returns focus to the row control.

## Inspector and overlays

- Keep the active track’s cover, title, artist, album, and status above the metadata tabs. Use text labels on all six tabs and keep them in view while fields scroll. Let the Basic form fit the inspector at the 900 × 650 minimum. Place paired values on shared rows and let long paths and lyrics wrap inside their own regions.
- Present settings as Library, Lyrics, and Providers & Fingerprinting sections using divider lines and shared field styles. Associate helper text with its field and preserve native controls for options and passwords.
- Keep dialog title and footer visible while their content scrolls. Use clear action verbs and mark only actions that discard, remove, or cancel work as destructive. In Preview & Save, align field, current value, and proposed value. In reviews, keep the track list beside the candidates and comparison, and keep each column independently readable.
- Use contextual empty states with one recovery instruction. Keep provider availability, job progress, errors, and save results in the owning UI. Use green for success, amber for attention, and red for failure or destructive text. Pair all state colors with a label or icon. Use immediate feedback and a visible keyboard focus ring in both themes.

## Visual audit

Check empty, populated, filtered, checked, and inspected states in light and dark at 900 × 650, 1180 × 780, and wider desktop sizes. Check long names and paths, header alignment, horizontal table scrolling, all metadata tabs, menu placement and focus, settings, batch edit, save preview, rename, both review modes, and collapsed and expanded activity. Verify source and packaged behavior with an isolated profile.
