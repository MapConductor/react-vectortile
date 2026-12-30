import React from 'react';
import { GeoPoint } from '@mapconductor/js-sdk-core';
import { VectorTileFeature } from '@mapconductor/js-vectortile';
export { VectorTileFeature, VectorTileRasteriser, VectorTileRasteriserOptions } from '@mapconductor/js-vectortile';
import { StyleRules } from '@mapconductor/js-vectorstyle';

interface VectorTileLayerProps {
    /**
     * A `style.json` URL, its raw text, or the parsed object.
     *
     * A vector source may name a PMTiles archive the way MapLibre does --
     * `"url": "pmtiles://https://…/file.pmtiles"`, or
     * `"tiles": ["pmtiles://<archive>/{z}/{x}/{y}"]` -- on every map. The
     * archive is read a range at a time, so the server has to support HTTP
     * `Range`; its zoom range and bounds come from its header unless the
     * style sets them.
     *
     * A source may also name a GeoPackage's feature tables --
     * `"url": "geopackage://https://…/file.gpkg"` -- each table a source layer
     * named after it. They are cut into vector tiles as the map asks for
     * them, reading only the rows a tile needs.
     */
    style: string | object;
    /**
     * Adjustments applied to the style before anything is drawn -- the same
     * rules `VectorStyle` takes, so "roads are white" or "no buildings"
     * reads the same wherever it is written.
     *
     * A rule that hides a role is the reason to reach for this rather than
     * editing the document: the layers are switched off in the document the
     * renderer is given, so nothing about them is drawn.
     *
     * ```tsx
     * rules={buildStyleRules((r) => {
     *     r.role(LayerRole.building, { visible: false });
     *     r.role(LayerRole.road, { visible: false });
     * })}
     * ```
     *
     * Left out, the style is drawn as its author wrote it and the compiler's
     * wasm is never fetched.
     */
    rules?: StyleRules;
    /**
     * Output tile size in pixels. Left out, the backend decides: a provider
     * that has registered a `RasterTilePreference` is answered, and anything
     * else gets 512.
     *
     * Bigger tiles are cheaper for the same screen -- the per-tile costs scale
     * with the count -- but ArcGIS's 3D SceneView picks the level as though
     * every tile were 256 pixels, so handing it 512 makes it fetch one level
     * deeper and four times as many tiles.
     */
    tileSize?: number;
    opacity?: number;
    visible?: boolean;
    /**
     * Where the ground sits among the map's raster layers; a higher value is
     * drawn above a lower one. The labels are drawn 1000 above it, so they
     * stay over the ground of the layers around it. android-vectortile's and
     * ios-vectortile's `zIndex` mean the same.
     *
     * Not used with `asBasemap` on a map that draws the style itself: the
     * style is then the map, beneath every layer.
     */
    zIndex?: number;
    maxZoom?: number;
    /**
     * Headers sent with every source tile request — auth tokens, API keys.
     * A PMTiles archive is read with them too.
     */
    headers?: Record<string, string>;
    /**
     * Reasons the style may not render as intended: undrawn layer types,
     * sources that cannot be fetched, Mapbox `imports`. Worth surfacing — the
     * failure mode that matters is a blank tile.
     */
    onDiagnostics?: (messages: string[]) => void;
    /**
     * Told of the feature a map click hits in a `geopackage://` source, and
     * where: the style's layers from the top down, each feature table read
     * through its spatial index near the point. Map clicks are not taken: the
     * map's own `onMapClick` still runs, first. Other sources (PMTiles, tile
     * URLs) have no features to read here. android-vectortile's and
     * ios-vectortile's `onClick` mean the same.
     */
    onClick?: (feature: VectorTileFeature, position: GeoPoint) => void;
    /**
     * The style is the basemap, not a layer over one.
     *
     * On a map that renders vector styles itself (MapLibre, Mapbox, MapTiler
     * -- anything registering `VectorStyleSupportKey`) this hands the style
     * over directly and mounts no raster layer at all: the fast path, and the
     * one an offline package will take. The style then *replaces* the map's
     * design and `opacity` does not apply. Elsewhere it changes nothing here;
     * the app blanks the map's own basemap (a `None` design) and the opaque
     * raster tiles are the map.
     */
    asBasemap?: boolean;
}
/**
 * Draws a MapLibre vector style on any map backend, by rendering it to raster
 * tiles in the browser and serving them through the SDK's local tile server.
 *
 * The backend only ever sees ordinary raster layers, which is what makes this
 * work on Google Maps, MapKit, Cesium, OpenLayers and the rest — none of which
 * can render a vector style themselves.
 *
 * Rendering runs in a Web Worker, so a viewport's worth of tiles does not stall
 * the map.
 *
 * Two layers are mounted, not one: the ground (fills, lines, circles) and a
 * transparent label overlay above it. To the map and the user they read as one
 * map. The halves render in parallel, and a glyph range landing redraws only
 * the transparent one, so a label appearing never blanks the map beneath it.
 *
 * Changing `style` recolours in place rather than rebuilding: the vector tiles
 * already fetched are reused, so only the rasterisation is redone.
 *
 * ```tsx
 * <VectorTileLayer style="https://example.com/style.json" opacity={0.9} />
 * ```
 */
declare function VectorTileLayer({ style, rules, tileSize: requestedTileSize, opacity, visible, zIndex, maxZoom, headers, onDiagnostics, onClick, asBasemap, }: VectorTileLayerProps): React.ReactElement | null;

export { VectorTileLayer };
export type { VectorTileLayerProps };
