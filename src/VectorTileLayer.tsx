import React, { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import {
    TileServerRegistry,
    createRasterLayerState,
    TileScheme,
    RasterTilePreferenceKey,
    VectorStyleSupportKey,
    type AttributionRule,
    type GeoPoint,
    type RasterLayerState,
} from '@mapconductor/js-sdk-core';
import { MapContext, RasterLayer, mapContextInternal, useMapServiceRegistry } from '@mapconductor/js-sdk-react';
import {
    HANDOVER_MS,
    PMTILES_RELEASE_MS,
    PMTilesSources,
    VectorTileProvider,
    devicePixelRatioClamped,
    geoPackageFeatureAt,
    serveGeoPackages,
    servePMTiles,
    styleAttributions,
    styleText,
    type VectorTileFeature,
} from '@mapconductor/js-vectortile';
import { NO_STYLE_RULES, type StyleRules } from '@mapconductor/js-vectorstyle';

export interface VectorTileLayerProps {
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

const clamp = (value: number): number => Math.min(1, Math.max(0, value));

/** How far above the ground the labels are drawn. `LABEL_Z_OFFSET` in android-vectortile. */
const LABEL_Z_OFFSET = 1000;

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
export function VectorTileLayer({
    style,
    rules,
    tileSize: requestedTileSize,
    opacity = 1,
    visible = true,
    zIndex = 0,
    maxZoom = 22,
    headers,
    onDiagnostics,
    onClick,
    asBasemap = false,
}: VectorTileLayerProps): React.ReactElement | null {
    // Map clicks: the feature of a geopackage:// source under the point, read
    // after the map's own onMapClick (addMapClickObserver does not take them).
    const mapContext = useContext(MapContext);
    const clickController = mapContext ? mapContextInternal(mapContext).controller : null;
    const clickRef = useRef({ onClick, style, headers, onDiagnostics });
    clickRef.current = { onClick, style, headers, onDiagnostics };
    const listensToClicks = onClick !== undefined;
    useEffect(() => {
        if (!clickController || !listensToClicks) return;
        let generation = 0;
        const stop = clickController.addMapClickObserver?.((point) => {
            const { style: current, headers: currentHeaders } = clickRef.current;
            const zoom = mapContext?.state?.cameraPosition.zoom;
            if (current === undefined || zoom === undefined) return;
            // Only the latest click is answered.
            const mine = ++generation;
            void geoPackageFeatureAt(current, currentHeaders, point.longitude, point.latitude, zoom)
                .then((feature) => {
                    if (feature && mine === generation) clickRef.current.onClick?.(feature, point);
                })
                .catch((error: unknown) => {
                    clickRef.current.onDiagnostics?.([`the clicked feature could not be read: ${String(error)}`]);
                });
        });
        return () => {
            generation++;
            stop?.();
        };
    }, [clickController, listensToClicks, mapContext]);

    const routeId = useMemo(
        () => `vectortile-${Math.random().toString(36).slice(2, 10)}`,
        [],
    );
    // Two routes from one provider. The user sees one map; the halves are
    // served, fetched and cached independently.
    const groundRoute = `${routeId}-ground`;
    const labelRoute = `${routeId}-labels`;

    // タイルの一辺はアプリの好みで決めてよく、既定は 512（1 枚あたりの固定費が
    // 枚数に比例するので、同じ画面なら大きいタイルのほうが安い）。ただし地図
    // SDK 側に都合があることがある: ArcGIS の 3D SceneView は「タイルは 256px」
    // という前提でレベルを選び、512 を渡すと 1 段深いレベルを 4 倍の枚数で引く。
    // 宣言しているプロバイダにはそれに従い、明示された値は常に優先する。
    const registry = useMapServiceRegistry();
    const preference = registry.get(RasterTilePreferenceKey);
    /** CSS px one tile covers on screen; what the style is read at. */
    const tileSize = requestedTileSize ?? preference?.preferredTileSize ?? 512;
    /** Pixels drawn per tile. */
    const pixelTileSize = Math.round(tileSize * devicePixelRatioClamped());
    /**
     * What the map is told. A map that lays tiles out in device px needs the
     * pixel count or it asks for a zoom one level too deep; one that lays
     * them out in CSS px needs the CSS size or everything doubles. Only the
     * provider knows which it is, so it says, through the preference.
     */
    const declaredTileSize = preference?.layoutInDevicePixels ? pixelTileSize : tileSize;

    // The direct path: the map draws the style itself and nothing below
    // mounts. Read on every render because a provider registers as it
    // initialises, and the ready re-render is when it first shows up.
    const direct = asBasemap ? registry.get(VectorStyleSupportKey) : undefined;

    const tileServer = useMemo(() => TileServerRegistry.get(), []);
    const providerRef = useRef<VectorTileProvider | null>(null);
    /** Takes down the GeoPackage routes the rasterised style reads from. */
    const geoPackageReleases = useRef<(() => void)[]>([]);
    const [ready, setReady] = useState(false);

    /**
     * The credits the style's sources ask for, carried by the layers themselves.
     *
     * The map's attribution overlay is fed from the rules of every visible
     * raster layer, so a credit attached here appears without the host writing
     * any UI and disappears when the layer unmounts. Nothing else about this
     * layer can be wrong while still looking right: the tiles draw perfectly
     * whether or not anyone is credited for them.
     *
     * No zoom or bounds narrowing on the rules. A source's `maxzoom` is where
     * its tiles stop, not where its data stops being on screen — past it the
     * renderer magnifies the deepest tile it has, so the data is still shown
     * and still has to be credited. Crediting a little too often costs a line
     * of text; crediting too rarely breaks a licence.
     */
    const [credits, setCredits] = useState<AttributionRule[]>([]);

    // Restyling keys off content, not object identity. A caller that builds its
    // style inline — which is exactly what a colour picker does — produces a new
    // object every render, and keying off identity would rerender the whole map
    // on every unrelated state change.
    const styleKey = useMemo(
        () => (typeof style === 'string' ? style : JSON.stringify(style)),
        [style],
    );
    const rulesJson = rules?.json ?? NO_STYLE_RULES.json;
    /**
     * What identifies the document actually drawn. The rules belong in it:
     * the same style with the buildings switched off is a different map, and
     * everything below that reacts to a restyle keys off this.
     */
    const drawnKey = `${styleKey}\u0000${rulesJson}`;
    // Read inside effects that must not re-run when the style changes.
    const styleRef = useRef(style);
    styleRef.current = style;
    const rulesRef = useRef(rulesJson);
    rulesRef.current = rulesJson;

    /**
     * The document as it will be drawn: the author's style with `rules`
     * applied to it.
     *
     * Applied to the document rather than sent as per-layer deltas, because
     * both halves of this layer -- the rasteriser and the handover to a map
     * that draws styles itself -- take a document. Without rules this
     * returns the author's style untouched and the compiler's wasm is never
     * loaded.
     */
    const drawnStyle = useCallback(
        async (report?: (messages: string[]) => void): Promise<string | object> => {
            const document = styleRef.current;
            const json = rulesRef.current;
            if (json === NO_STYLE_RULES.json) return document;
            const { compileStyle } = await import('@mapconductor/js-vectorstyle');
            const compiled = await compileStyle(await styleText(document), json);
            if (compiled.diagnostics.length > 0) report?.([...compiled.diagnostics]);
            return compiled.style as object;
        },
        [],
    );

    // Bumped on every restyle and threaded into the tile URL. Without it the
    // new template is byte-identical to the old one, so the map serves the
    // raster tiles it already holds and nothing appears to change.
    const [styleVersion, setStyleVersion] = useState(0);

    // Bumped when glyphs land. The map only refetches a raster source whose URL
    // changed, so the generation has to reach the template.
    const [glyphGeneration, setGlyphGeneration] = useState(0);

    // Normally one each, briefly two while a replacement takes over.
    const [grounds, setGrounds] = useState<RasterLayerState[]>([]);
    const [labels, setLabels] = useState<RasterLayerState[]>([]);

    // Applied at creation so a layer never mounts at the wrong opacity, then
    // pushed onto the live states by the effect at the bottom.
    const opacityRef = useRef(opacity);
    opacityRef.current = opacity;
    const visibleRef = useRef(visible);
    visibleRef.current = visible;
    const zIndexRef = useRef(zIndex);
    zIndexRef.current = zIndex;

    // The service worker has to be controlling the page before any tile request
    // is made, otherwise the first requests 404 before the route exists.
    useEffect(() => {
        if (direct) return;
        let cancelled = false;

        (async () => {
            tileServer.startServiceWorker('/tile-sw.js');
            await tileServer.waitForController();

            const releases: (() => void)[] = [];
            const style = await serveGeoPackages(
                await drawnStyle(onDiagnostics),
                headers,
                tileServer,
                releases,
                onDiagnostics,
            );
            if (cancelled) {
                releases.forEach((done) => done());
                return;
            }
            geoPackageReleases.current = releases;
            const provider = await VectorTileProvider.create({
                style,
                tileSize: pixelTileSize,
                displayTileSize: tileSize,
                cacheBytes: 48 * 1024 * 1024,
                persistSourceTiles: true,
                persistRenderedTiles: true,
                headers,
                onWarning: (message: string) => onDiagnostics?.([message]),
            });
            if (cancelled) {
                provider.dispose();
                return;
            }
            providerRef.current = provider;

            // Glyphs arrive after the tiles that need them: a range is a round
            // trip and a tile at low zoom wants dozens, so tiles are drawn with
            // whatever is loaded and the overlay is replaced once more arrives.
            provider.onGlyphsLoaded = (generation: number) => {
                setGlyphGeneration(generation);
            };

            tileServer.register(groundRoute, provider.groundTiles);
            tileServer.register(labelRoute, provider.labelTiles);

            if (provider.diagnostics.length > 0) onDiagnostics?.(provider.diagnostics);
            setCredits(provider.attributions.map((attribution) => ({ attribution })));
            setReady(true);
        })().catch((error: unknown) => {
            onDiagnostics?.([`style could not be loaded: ${String(error)}`]);
        });

        return () => {
            cancelled = true;
            setReady(false);
            setGrounds([]);
            setLabels([]);
            tileServer.unregister(groundRoute);
            tileServer.unregister(labelRoute);
            providerRef.current?.dispose();
            providerRef.current = null;
            geoPackageReleases.current.splice(0).forEach((done) => done());
        };
        // `style` is handled by the restyle effect below, not by rebuilding.
        // `headers` and `onDiagnostics` are deliberately not dependencies: a new
        // object identity each render would tear down and rebuild the renderer.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [routeId, tileServer, tileSize, pixelTileSize, direct]);

    // Handed over rather than rasterised. Keyed on the style's content, so a
    // recolour is a new handoff; the support cancels the clear a remount
    // would otherwise cause.
    useEffect(() => {
        if (!direct) return;
        let cancelled = false;
        const releases: (() => void)[] = [];
        const release = () => releases.splice(0).forEach((done) => done());
        void drawnStyle(onDiagnostics)
            .then(async (document) => {
                // `pmtiles://` sources: not every map reads them (Mapbox does
                // not), so the archives are read here and their tiles served
                // from the local tile server, the same way on every map.
                // Opening an archive reads it, so the style is shown once that
                // is done. `geopackage://` sources: no map reads them, so the
                // same.
                const withGeoPackages = await serveGeoPackages(document, headers, tileServer, releases, onDiagnostics);
                const shown = PMTilesSources.mayName(withGeoPackages)
                    ? await servePMTiles(withGeoPackages, headers, tileServer, releases)
                    : withGeoPackages;
                if (cancelled) {
                    release();
                    return;
                }
                direct.showStyle(shown, styleAttributions(document));
                onDiagnostics?.(['direct: the map draws the style itself']);
            })
            .catch((error: unknown) => {
                onDiagnostics?.([`style could not be applied: ${String(error)}`]);
            });
        return () => {
            cancelled = true;
            direct.clearStyle();
            // After the clear's grace period, so that a remount handing the
            // same style straight back never finds its tiles gone.
            setTimeout(release, PMTILES_RELEASE_MS);
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [direct, drawnKey]);

    // Restyle in place. The vector tiles are unchanged — only the paint applied
    // to them — so this costs a re-rasterise and no network traffic.
    const appliedStyleKey = useRef<string | null>(null);
    useEffect(() => {
        const provider = providerRef.current;
        if (!provider || !ready) return;
        // The boot effect already applied whatever style was current then.
        if (appliedStyleKey.current === null) {
            appliedStyleKey.current = drawnKey;
            return;
        }
        if (appliedStyleKey.current === drawnKey) return;
        appliedStyleKey.current = drawnKey;

        let cancelled = false;
        const releases: (() => void)[] = [];
        drawnStyle(onDiagnostics)
            .then((document) => serveGeoPackages(document, headers, tileServer, releases, onDiagnostics))
            .then((document) => provider.setStyle(document))
            .then((diagnostics) => {
                // The routes the previous style read from go once the tiles
                // drawn from them have been replaced.
                const previous = geoPackageReleases.current;
                geoPackageReleases.current = releases;
                setTimeout(() => previous.forEach((done) => done()), HANDOVER_MS);
                if (cancelled) return;
                if (diagnostics.length > 0) onDiagnostics?.(diagnostics);
                setCredits(provider.attributions.map((attribution) => ({ attribution })));
                setStyleVersion((version) => version + 1);
            })
            .catch((error: unknown) => {
                onDiagnostics?.([`style could not be applied: ${String(error)}`]);
            });

        return () => {
            cancelled = true;
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [drawnKey, ready]);

    /**
     * The ground: geometry only, and nothing a font does can invalidate it.
     *
     * Keyed by the style alone. A glyph range landing must not reach this
     * layer — that is the whole reason the halves are separate.
     */
    useEffect(() => {
        if (!ready) return;
        const next = createRasterLayerState({
            id: `${groundRoute}-s${styleVersion}`,
            source: {
                type: 'UrlTemplate',
                template: tileServer.urlTemplate({
                    routeId: groundRoute,
                    tileSize: declaredTileSize,
                    cacheKey: `s${styleVersion}`,
                }),
                tileSize: declaredTileSize,
                maxZoom,
                attributionRules: credits,
                scheme: TileScheme.XYZ,
            },
            opacity: clamp(opacityRef.current),
            visible: visibleRef.current,
            zIndex: zIndexRef.current,
        });
        setGrounds((prev) => [...prev, next]);
        const timer = setTimeout(() => setGrounds((prev) => prev.slice(-1)), HANDOVER_MS);
        return () => clearTimeout(timer);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [ready, styleVersion, credits, tileSize, pixelTileSize, declaredTileSize, maxZoom, groundRoute]);

    /**
     * The labels: replaced on a restyle and on every glyph arrival, added
     * after the ground and after the generation they take over from.
     */
    useEffect(() => {
        if (!ready) return;
        const next = createRasterLayerState({
            id: `${labelRoute}-s${styleVersion}-g${glyphGeneration}`,
            source: {
                type: 'UrlTemplate',
                template: tileServer.urlTemplate({
                    routeId: labelRoute,
                    tileSize: declaredTileSize,
                    cacheKey: `s${styleVersion}-g${glyphGeneration}`,
                }),
                tileSize: declaredTileSize,
                maxZoom,
                // Both halves carry the credit: the attribution overlay
                // deduplicates, so printing it twice costs nothing, and hiding
                // either half cannot silence it.
                attributionRules: credits,
                scheme: TileScheme.XYZ,
            },
            opacity: clamp(opacityRef.current),
            visible: visibleRef.current,
            // Set as it is mounted, above the generation it replaces.
            zIndex: zIndexRef.current + LABEL_Z_OFFSET,
        });
        setLabels((prev) => {
            next.zIndex = zIndexRef.current + LABEL_Z_OFFSET + prev.length;
            return [...prev, next];
        });
        const timer = setTimeout(() => setLabels((prev) => prev.slice(-1)), HANDOVER_MS);
        return () => clearTimeout(timer);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [ready, styleVersion, glyphGeneration, credits, tileSize, pixelTileSize, declaredTileSize, maxZoom, labelRoute]);

    // Pushed onto the existing states rather than rebuilding them: opacity,
    // visibility and stacking do not change what a tile contains, so nothing
    // has to refetch. The labels stay 1000 above the ground, the newest on top.
    useEffect(() => {
        for (const state of grounds) {
            state.opacity = clamp(opacity);
            state.visible = visible;
            state.zIndex = zIndex;
        }
        labels.forEach((state, i) => {
            state.opacity = clamp(opacity);
            state.visible = visible;
            state.zIndex = zIndex + LABEL_Z_OFFSET + i;
        });
    }, [grounds, labels, opacity, visible, zIndex]);

    if (direct || grounds.length === 0) return null;
    return (
        <>
            {/* Ground first: the providers that ignore zIndex stack in mount
                order, so the labels are added after the ground. */}
            {grounds.map((state) => (
                <RasterLayer key={state.id} state={state} />
            ))}
            {labels.map((state) => (
                <RasterLayer key={state.id} state={state} />
            ))}
        </>
    );
}
