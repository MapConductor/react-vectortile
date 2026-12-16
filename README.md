# @mapconductor/react-vectortile

Renders a MapLibre vector style as raster tiles, so any MapConductor backend can
display one — including the several that cannot read a vector style at all
(Google Maps, MapKit, HERE, ArcGIS, Cesium).

This package is a thin React component. The renderer itself is a Rust/wasm
build from [MapConductor/vectortile](https://github.com/MapConductor/vectortile),
shipped in `@mapconductor/js-vectortile` (a dependency) under `vendor/`. That
package's build fetches it from the release pinned in its
`scripts/vector-assets.json` and checks its SHA-256. To use a local build
instead, set `MAPCONDUCTOR_VECTORTILE_DIR` to a checkout of
mapconductor-vectortile when building js-vectortile.

```tsx
import { VectorTileLayer } from '@mapconductor/react-vectortile';

<MapView>
    <VectorTileLayer
        style="https://tiles.versatiles.org/assets/styles/colorful/style.json"
        opacity={0.9}
        onDiagnostics={(messages) => console.warn(messages)}
    />
</MapView>;
```

## Demo

[![A vector style rendered as raster tiles and recoloured](https://raw.githubusercontent.com/MapConductor/react-vectortile/develop/docs/images/demo.jpg)](https://demo-react.mapconductor.com/maplibre/vector-tile/en)

The [live demo](https://demo-react.mapconductor.com/maplibre/vector-tile/en) renders a vector style with `VectorTileLayer` and recolours it in place from the colour pickers. The provider can be switched at the top of the page, including ones that cannot read a vector style themselves.

## Props

| prop | default | |
| --- | --- | --- |
| `style` | — | A `style.json` URL, its raw text, or the parsed object. |
| `tileSize` | `512` | Output tile size in pixels. |
| `opacity` | `1` | |
| `zIndex` | `0` | Order among raster layers; the labels share it. |
| `visible` | `true` | |
| `maxZoom` | `22` | |
| `headers` | — | Sent with every source tile request — auth tokens, API keys. |
| `onDiagnostics` | — | Reasons the style may not render as intended. |

### Sources read from files

Besides tile URLs, a vector source may name a file the map cannot read by itself:

- `"url": "pmtiles://https://…/file.pmtiles"` — a PMTiles archive, read a range at a time.
- `"url": "geopackage://https://…/file.gpkg"` — a GeoPackage's feature tables, each a source layer
  named after the table, cut into tiles in the browser as the map asks for them (only the rows a
  tile needs are read, through the table's R-tree). A relative location is read against the page.

Both are served from the local tile server, so they need a secure context, and they work the same
whether this layer rasterises the style or hands it to a map that draws it (`asBasemap`).

## Restyling

Passing a new `style` recolours in place: the vector tiles already fetched are
reused and only the rasterisation is redone, so a palette change costs no
network traffic. `examples/basic` has a page that does this with colour pickers.

`style` is compared by content, not object identity, so building it inline —
which is what a colour picker does — is safe.

## Requirements

The tile service worker must be reachable at `/tile-sw.js`, the same requirement
`@mapconductor/react-heatmap` has. `VectorTileLayer` registers it and waits for
it to control the page before requesting a tile. Service workers need a secure
context: `localhost` over plain HTTP is fine, but LAN access needs HTTPS.

## How it draws

Two raster layers are mounted, not one:

- the **ground** — fills, lines and circles, the half no font arriving can change
- a transparent **label overlay** above it, replaced on its own when glyph ranges land

To the map and the user they read as one map. The halves render in parallel, and
a glyph range landing redraws only the transparent one, so a label appearing
never blanks the map beneath it. Replacing a raster layer's URL is
remove-then-add, so the replacement is mounted alongside its predecessor and the
old one dropped a moment later — a handover rather than a gap.

Attribution is handled for you: the credits the style's sources ask for are
attached to both layers, so they appear in the map's attribution overlay without
the host writing any UI and disappear when the layer unmounts. A basemap drawing
OpenStreetMap requires the credit, so this is not cosmetic.

## Limits

`onDiagnostics` reports layer types the renderer will not draw, sources it
cannot fetch, and Mapbox `imports` — anything about the style that will not
render as intended. The failure mode that matters is a blank tile, so it is
worth surfacing.

## Development

This repository is a submodule of
[react-sdk](https://github.com/MapConductor/react-sdk), which links it with
`@mapconductor/js-sdk-core`, `@mapconductor/js-sdk-react` and
`@mapconductor/js-vectorstyle` as npm workspaces. Build it from there:

```sh
# in react-sdk
npm run build --workspace @mapconductor/react-vectortile
```

The public API is frozen in `api/react-vectortile.api.d.ts`; react-sdk's
`node scripts/api-surface.mjs check` compares against it.

## License

Apache License 2.0. See [LICENSE](./LICENSE).
