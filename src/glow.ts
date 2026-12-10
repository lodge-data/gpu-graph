/**
 * Glow: draw the graph as light that adds up.
 *
 * Drawn the ordinary way, nodes cover each other, so past a few hundred
 * thousand a dense region is a flat carpet and only the topmost dots count.
 * Here every node and edge adds light to a floating-point buffer, and one tone
 * curve maps the sum to the screen. Density becomes brightness, however many
 * nodes land on a pixel.
 *
 * Color sets hue and never brightness: every color is scaled to the same total
 * light first, so a red node and a blue one add the same amount and a vivid
 * category cannot look more common than it is.
 *
 * Three parts: node and edge layers whose shaders emit light, an effect that
 * draws only those layers into the buffer, and a layer that tone-maps the
 * buffer onto the canvas, under labels and overlays.
 *
 * Nodes are cheap and edges are not: three million lines take about 100 ms a
 * frame on a laptop. So edges are dealt into exposures of ``EXPOSURE_EDGES``,
 * each an even sample of all of them. A moving camera gets one exposure,
 * scaled up to the light of the whole set. A camera at rest adds one more each
 * frame until every edge is in, and then the buffer is kept: hover, labels and
 * overlays redraw over it without drawing the graph again.
 */

import {
  _LayersPass as LayersPass,
  Layer,
  type Effect,
  type LayerContext,
  type LayersPassRenderOptions,
  type UpdateParameters,
} from "@deck.gl/core";
import { LineLayer, ScatterplotLayer } from "@deck.gl/layers";
import { Model } from "@luma.gl/engine";
import { binaryLayerData, EDGE_LAYER_ID, NODE_LAYER_ID, NODE_RADIUS_MAX_PX } from "./layers.ts";
import type { GpuGraphScene } from "./scene.ts";

export const GLOW_LAYER_ID = "network-binary-gpu-glow";
const GLOW_PASS = "gpu-graph-glow";

/** Edges drawn per frame. */
export const EXPOSURE_EDGES = 150_000;

/** Softer than ordinary labels, which would be the brightest thing on
 *  screen. */
export const GLOW_LABEL_COLOR: [number, number, number, number] = [255, 255, 255, 150];

/** Smallest radius of a node's soft disc. Smaller than an ordinary node's
 *  floor: light adds up, so small dots stay visible where they are many. */
export const GLOW_NODE_RADIUS_MIN_PX = 1.6;

const ADD_LIGHT = {
  depthWriteEnabled: false,
  depthCompare: "always",
  blend: true,
  blendColorOperation: "add",
  blendColorSrcFactor: "src-alpha",
  blendColorDstFactor: "one",
  blendAlphaOperation: "add",
  blendAlphaSrcFactor: "one",
  blendAlphaDstFactor: "one",
} as const;

/** The same total light for every hue. Black has no hue and adds none. */
const HUE_LIGHT = `\
vec3 glow_hue(vec3 srgb) {
  vec3 light = pow(srgb, vec3(2.2));
  return light / max(light.r + light.g + light.b, 1e-4);
}
`;

class GlowNodeLayer extends ScatterplotLayer {
  static override layerName = "GlowNodeLayer";

  override getShaders() {
    return {
      ...super.getShaders(),
      inject: {
        "fs:#decl": HUE_LIGHT,
        // A soft disc: full light at the center, none at the rim.
        "fs:DECKGL_FILTER_COLOR": `\
color.rgb = glow_hue(color.rgb);
color.a *= exp(-4.5 * dot(geometry.uv, geometry.uv));
`,
      },
    };
  }
}

class GlowEdgeLayer extends LineLayer<unknown, { exposure: number }> {
  static override layerName = "GlowEdgeLayer";

  override getShaders() {
    return {
      ...super.getShaders(),
      inject: {
        // A line's light thins as it gets longer on screen, so a hub's many
        // long lines do not outshine the nodes they cross.
        "vs:#main-end": `\
vColor.a /= pow(1.0 + length((target.xy - source.xy) * project.viewportSize * 0.5) / 20.0, 0.8);
`,
        "fs:#decl": HUE_LIGHT,
        "fs:DECKGL_FILTER_COLOR": `\
color.rgb = glow_hue(color.rgb);
color.a *= exp(-3.0 * geometry.uv.y * geometry.uv.y);
`,
      },
    };
  }
}

/** How many exposures a scene's edges are dealt into. */
export function exposureCount(scene: GpuGraphScene): number {
  return Math.max(1, Math.ceil(scene.edgeWidths.length / EXPOSURE_EDGES));
}

/** Edges ``exposure``, ``exposure + count``, ``exposure + 2 * count`` and so
 *  on: with edges in order of importance, an even sample of every kind. */
export function edgeExposure(scene: GpuGraphScene, exposure: number, count: number) {
  const length = Math.max(0, Math.ceil((scene.edgeWidths.length - exposure) / count));
  const source = new Float32Array(length * 3);
  const target = new Float32Array(length * 3);
  const colors = new Uint8ClampedArray(length * 4);
  const widths = new Float32Array(length);
  for (let out = 0, edge = exposure; out < length; out += 1, edge += count) {
    for (let axis = 0; axis < 3; axis += 1) {
      source[out * 3 + axis] = scene.edgeSourcePositions[edge * 3 + axis];
      target[out * 3 + axis] = scene.edgeTargetPositions[edge * 3 + axis];
    }
    for (let channel = 0; channel < 4; channel += 1) {
      colors[out * 4 + channel] = scene.edgeColors[edge * 4 + channel];
    }
    widths[out] = scene.edgeWidths[edge];
  }
  return { length, source, target, colors, widths };
}

/** The scene's nodes, giving ``1 / exposures`` of their light: they are drawn
 *  again in every exposure. */
function createGlowNodeLayer(scene: GpuGraphScene, exposures: number) {
  return new GlowNodeLayer({
    id: NODE_LAYER_ID,
    data: binaryLayerData({
      length: scene.nodeCount,
      attributes: {
        getPosition: { value: scene.nodePositions, size: 3 },
        getRadius: { value: scene.nodeRadii, size: 1 },
        getFillColor: { value: scene.nodeFillColors, size: 4 },
      },
    }),
    coordinateSystem: "cartesian",
    // deck.gl applies a 2.2 gamma to opacity. Light is linear.
    opacity: (1 / exposures) ** 2.2,
    radiusUnits: "common",
    radiusMinPixels: GLOW_NODE_RADIUS_MIN_PX,
    radiusMaxPixels: NODE_RADIUS_MAX_PX,
    filled: true,
    stroked: false,
    pickable: true,
    parameters: ADD_LIGHT,
  });
}

/** One exposure of the scene's edges. */
function createGlowEdgeLayer(scene: GpuGraphScene, exposure: number, exposures: number) {
  const { length, source, target, colors, widths } = edgeExposure(scene, exposure, exposures);
  return new GlowEdgeLayer({
    id: `${EDGE_LAYER_ID}-${exposure}`,
    exposure,
    data: binaryLayerData({
      length,
      attributes: {
        getSourcePosition: { value: source, size: 3 },
        getTargetPosition: { value: target, size: 3 },
        getColor: { value: colors, size: 4 },
        getWidth: { value: widths, size: 1 },
      },
    }),
    coordinateSystem: "cartesian",
    widthUnits: "pixels",
    pickable: false,
    parameters: ADD_LIGHT,
  });
}

function emitsLight(layer: Layer): boolean {
  return layer instanceof GlowNodeLayer || layer instanceof GlowEdgeLayer;
}

/** Deck's layer filter for a canvas with glow: the light layers go to the
 *  light buffer and to picking, never straight to the screen. */
export function glowLayerFilter({
  layer,
  isPicking,
  renderPass,
}: {
  layer: Layer;
  isPicking: boolean;
  renderPass: string;
}): boolean {
  return isPicking || emitsLight(layer) === (renderPass === GLOW_PASS);
}

type Device = LayerContext["device"];
type Texture = ReturnType<Device["createTexture"]>;
type Framebuffer = ReturnType<Device["createFramebuffer"]>;

/** Draws the light layers into a half-float buffer, one exposure a frame. */
export class GlowEffect implements Effect {
  readonly id = "gpu-graph-glow";
  readonly props = null;
  private pass: LayersPass | null = null;
  private target: { light: Texture; framebuffer: Framebuffer } | null = null;
  /** Zero until there is a scene to draw. */
  private exposures = 0;
  /** Exposures in the buffer now, and the camera they were drawn for. */
  private exposed = 0;
  private camera: readonly number[] = [];

  get light(): Texture | null {
    return this.target?.light ?? null;
  }

  /** What the buffer is multiplied by to stand for every exposure. */
  get gain(): number {
    return this.exposures / Math.max(1, this.exposed);
  }

  /** True until every exposure is in the buffer: draw another frame. */
  get isDeveloping(): boolean {
    return this.exposed < this.exposures;
  }

  /** Start over, for a new scene of ``exposures`` exposures. */
  restart(exposures: number): void {
    this.exposures = exposures;
    this.exposed = 0;
  }

  setup({ device }: { device: Device }): void {
    this.pass = new LayersPass(device, { id: GLOW_PASS });
  }

  preRender(options: LayersPassRenderOptions): void {
    if (!this.pass || options.isPicking) return;
    const canvas = options.canvasContext ?? this.pass.device.canvasContext;
    if (!canvas) return;
    const [width, height] = canvas.getDrawingBufferSize();
    const { light, framebuffer } = this.resize(this.pass.device, width, height);
    const camera = options.viewports.flatMap((viewport) => [...viewport.viewProjectionMatrix]);
    if (camera.length !== this.camera.length || camera.some((value, index) => value !== this.camera[index])) {
      this.camera = camera;
      this.exposed = 0;
    }
    const exposure = this.exposed;
    const isNext = (layer: Layer) => layer instanceof GlowEdgeLayer && layer.props.exposure === exposure;
    if (!this.isDeveloping || !options.layers.some(isNext)) return;
    this.pass.render({
      ...options,
      pass: GLOW_PASS,
      layerFilter: ({ layer }) => layer instanceof GlowNodeLayer || isNext(layer),
      target: framebuffer,
      effects: [],
      clearCanvas: exposure === 0,
    });
    light.generateMipmapsWebGL();
    this.exposed += 1;
  }

  private resize(device: Device, width: number, height: number) {
    if (this.target?.light.width === width && this.target.light.height === height) return this.target;
    this.release();
    this.exposed = 0;
    const light = device.createTexture({
      id: "gpu-graph-glow-light",
      format: "rgba16float",
      width,
      height,
      mipLevels: Math.floor(Math.log2(Math.max(width, height))) + 1,
      sampler: { minFilter: "linear", magFilter: "linear", mipmapFilter: "linear" },
    });
    const framebuffer = device.createFramebuffer({ id: "gpu-graph-glow", width, height, colorAttachments: [light] });
    this.target = { light, framebuffer };
    return this.target;
  }

  private release(): void {
    this.target?.framebuffer.destroy();
    this.target?.light.destroy();
    this.target = null;
  }

  cleanup(): void {
    this.release();
    this.pass = null;
  }
}

/**
 * One triangle over the canvas. It also meters the light, here rather than
 * per pixel so it runs three times a frame: ``reference`` is the light of a
 * typical lit pixel, the mean of a coarse copy of the buffer weighted by its
 * own light, so how much of the screen is empty does not matter. Its floor
 * keeps a view of a few nodes from being brightened without end.
 */
const TONE_MAP_VS = `\
#version 300 es
precision highp float;
uniform sampler2D light;
layout(std140) uniform glowUniforms { float gain; } glow;
out vec2 coordinate;
flat out float reference;

const int METER = 24;

void main() {
  coordinate = vec2(gl_VertexID == 1 ? 2.0 : 0.0, gl_VertexID == 2 ? 2.0 : 0.0);
  gl_Position = vec4(coordinate * 2.0 - 1.0, 0.0, 1.0);
  ivec2 size = textureSize(light, 0);
  float level = log2(float(max(size.x, size.y)) / float(METER));
  float sum = 0.0;
  float weighted = 0.0;
  for (int y = 0; y < METER; y++) {
    for (int x = 0; x < METER; x++) {
      float l = dot(textureLod(light, (vec2(x, y) + 0.5) / float(METER), level).rgb, vec3(glow.gain));
      sum += l;
      weighted += l * l;
    }
  }
  reference = max(weighted / max(sum, 1e-6), 0.02);
}
`;

/** The tone curve: near linear in the dark, logarithmic in the dense, with a
 *  trace of bloom, and white only at the very top. */
const TONE_MAP_FS = `\
#version 300 es
precision highp float;
uniform sampler2D light;
layout(std140) uniform glowUniforms { float gain; } glow;
in vec2 coordinate;
flat in float reference;
out vec4 fragColor;

void main() {
  vec3 c = glow.gain * (textureLod(light, coordinate, 0.0).rgb + 0.15 * textureLod(light, coordinate, 3.0).rgb);
  float level = min(1.0, asinh(4.0 * dot(c, vec3(1.0)) / reference) / asinh(18.0));
  level = pow(level, 1.5);
  vec3 hue = c / max(max(c.r, max(c.g, c.b)), 1e-6);
  vec3 srgb = pow(level * mix(hue, vec3(1.0), 0.65 * pow(level, 4.0)), vec3(1.0 / 2.2));
  fragColor = vec4(srgb, max(srgb.r, max(srgb.g, srgb.b)));
}
`;

const GLOW_UNIFORMS = { name: "glow", uniformTypes: { gain: "f32" } } as const;

interface GlowLayerProps {
  effect: GlowEffect;
}

/** Tone-maps the light buffer onto the canvas. */
class GlowLayer extends Layer<GlowLayerProps> {
  static override layerName = "GlowLayer";
  declare state: { model: Model };

  override initializeState(): void {
    this.setState({
      model: new Model(this.context.device, {
        id: `${this.props.id}-tone-map`,
        vs: TONE_MAP_VS,
        fs: TONE_MAP_FS,
        modules: [GLOW_UNIFORMS],
        topology: "triangle-list",
        vertexCount: 3,
        parameters: {
          depthWriteEnabled: false,
          depthCompare: "always",
          blend: true,
          blendColorOperation: "add",
          blendColorSrcFactor: "one",
          blendColorDstFactor: "one-minus-src-alpha",
          blendAlphaOperation: "add",
          blendAlphaSrcFactor: "one",
          blendAlphaDstFactor: "one-minus-src-alpha",
        },
      }),
    });
  }

  override shouldUpdateState({ changeFlags }: UpdateParameters<this>): boolean {
    return Boolean(changeFlags.propsChanged);
  }

  /** The tone map uses none of deck.gl's shader modules. */
  override setShaderModuleProps(): void {}

  override draw({ renderPass }: { renderPass: Parameters<Model["draw"]>[0] }): void {
    const light = this.props.effect.light;
    if (!light) return;
    this.state.model.shaderInputs.setProps({ glow: { gain: this.props.effect.gain } });
    this.state.model.setBindings({ light });
    this.state.model.draw(renderPass);
  }

  override finalizeState(context: LayerContext): void {
    super.finalizeState(context);
    this.state.model.destroy();
  }
}

/** A renderer's glow: the effect for its canvas and the layers of its scene. */
export class Glow {
  readonly effect = new GlowEffect();
  private readonly toneMap = new GlowLayer({ id: GLOW_LAYER_ID, effect: this.effect });
  /** One scene's layers, its edge exposures made one a frame. */
  private drawn: { scene: GpuGraphScene; exposures: number; nodes: Layer; edges: Layer[] } | null = null;

  /** The scene as light. Each call adds one edge exposure until the scene has
   *  them all, so a large window is uploaded over many frames. */
  layers(scene: GpuGraphScene): Layer[] {
    if (this.drawn?.scene !== scene) {
      const exposures = exposureCount(scene);
      this.drawn = { scene, exposures, nodes: createGlowNodeLayer(scene, exposures), edges: [] };
      this.effect.restart(exposures);
    }
    const { exposures, nodes, edges } = this.drawn;
    if (edges.length < exposures) edges.push(createGlowEdgeLayer(scene, edges.length, exposures));
    return [...edges, nodes, this.toneMap];
  }

  /** True while the scene still has exposures ``layers`` has not made. */
  get hasMoreLayers(): boolean {
    return this.drawn !== null && this.drawn.edges.length < this.drawn.exposures;
  }
}
