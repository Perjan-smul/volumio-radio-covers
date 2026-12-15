# Extended Cover Finder (branch `extended-cover-finder`)

Radio Covers grows into an extension of Volumio's own cover search. Decided:

- **Fill in, never replace.** Volumio looks for a cover first (in the music folder, in the file,
  online at meta.volumio.org by artist and album). Only where its albumart service sends its
  default picture, a source's icon, or nothing, does the plugin look one up at iTunes / Deezer.
- **Own music files by artist + album**, so every track of an album gets the same cover; the
  album with exactly that name wins over a deluxe edition.
- **Other sources** (Bluetooth, DLNA/UPnP, ...) **by artist + title**, cover only, text unchanged.
- **Web radio and radio over AirPlay** stay as they are (artist + title, learned order per
  station, station name, "Ad break"); AirPlay keeps replacing Volumio's lookup, which searches by
  the station name as album there.
- **Name**: shown as "Extended Cover Finder"; the plugin keeps its internal name `radio_covers`,
  so it updates in place and keeps what it learned.
- **Timing**: merged into `main` and offered to Volumio after the review of
  volumio/volumio-plugins-sources-bookworm#318.

Open: a separate on/off switch for other sources (now under "Album covers"); the settings texts
of the 28 other languages still describe the radio-only behaviour.
