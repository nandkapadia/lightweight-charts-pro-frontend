/**
 * @fileoverview Trade Rectangle Primitive for visualizing trades on charts
 *
 * This module provides a custom primitive for TradingView's Lightweight Charts that
 * renders rectangular overlays representing trade entry/exit periods. It includes
 * interactive tooltip support via the TooltipManager system and uses the template
 * engine for customizable tooltip content.
 *
 * Key Features:
 * - Draws filled rectangles spanning trade duration (entry to exit time)
 * - Interactive hit testing for tooltip display on hover
 * - Template-based tooltip content with trade data placeholders
 * - Automatic coordinate conversion and validation
 * - Event-driven updates on chart pan/zoom
 * - Proper cleanup to prevent memory leaks
 *
 * Architecture:
 * - TradeRectanglePrimitive: Main primitive implementing ISeriesPrimitive
 * - TradeRectangleView: View layer handling coordinate conversion
 * - TradeRectangleRenderer: Rendering layer drawing to canvas
 * - TooltipManager: Decoupled tooltip coordination system
 *
 * @see {@link https://tradingview.github.io/lightweight-charts/docs/api/interfaces/ISeriesPrimitive}
 * @see {@link TooltipManager} for tooltip system architecture
 */

// Third Party Imports
import {
  IPrimitivePaneRenderer,
  IPrimitivePaneView,
  ISeriesPrimitive,
  IChartApi,
  ISeriesApi,
  Coordinate,
  UTCTimestamp,
  PrimitiveHoveredItem,
} from "lightweight-charts";

// Local Imports
import { ChartCoordinateService } from "../services/ChartCoordinateService";
import { logger } from "../utils/logger";
import { TooltipManager } from "../plugins/chart/TooltipManager";
import {
  TradeTemplateProcessor,
  TradeTemplateData,
} from "../services/TradeTemplateProcessor";
import {
  TradeRectangleHoverTarget,
  registerTradeRectangleHover,
  unregisterTradeRectangleHover,
} from "./tradeRectangleHover";
import { normalizeTime } from "../utils/timeNormalization";

/**
 * Map a trade time to an X pixel when timeToCoordinate returns null.
 * Times outside the visible range clamp to the edges; times inside
 * interpolate across the pane width so partially visible trades stay aligned.
 */
function clipTimeToX(
  time: number,
  x: number | null,
  visFrom: number,
  visTo: number,
  width: number,
): number {
  if (x !== null && isFinite(x)) {
    return x;
  }
  if (time < visFrom) {
    return 0;
  }
  if (time > visTo) {
    return width;
  }
  const span = visTo - visFrom;
  if (span <= 0) {
    return 0;
  }
  return ((time - visFrom) / span) * width;
}

/**
 * Trade rectangle data structure
 *
 * Represents a single trade visualization as a rectangular overlay on the chart.
 * The rectangle spans from entry time/price to exit time/price.
 *
 * @interface TradeRectangleData
 * @property {UTCTimestamp} time1 - Entry time (UNIX timestamp in seconds)
 * @property {UTCTimestamp} time2 - Exit time (UNIX timestamp in seconds)
 * @property {number} price1 - Entry price
 * @property {number} price2 - Exit price
 * @property {string} fillColor - Fill color (hex or rgba)
 * @property {string} borderColor - Border color (hex or rgba)
 * @property {number} borderWidth - Border width in pixels
 * @property {number} opacity - Fill opacity (0.0 to 1.0)
 * @property {number} [quantity] - Optional trade quantity
 * @property {string} [notes] - Optional trade notes
 * @property {string} [tradeId] - Optional unique trade identifier
 * @property {boolean} [isProfitable] - Optional profitability flag
 */
interface TradeRectangleData {
  time1: UTCTimestamp;
  time2: UTCTimestamp;
  price1: number;
  price2: number;
  fillColor: string;
  borderColor: string;
  borderWidth: number;
  opacity: number;
  quantity?: number;
  notes?: string;
  tradeId?: string;
  isProfitable?: boolean;
  entryPrice?: number;
  exitPrice?: number;
  pnl?: number;
  pnlPercentage?: number;
  tradeType?: string;
  // Allow any additional custom data for template access
  [key: string]: any;
}

/**
 * Options for customizing trade rectangle tooltips
 *
 * Configures tooltip behavior and appearance for trade rectangles.
 * Integrates with the TooltipManager system for coordinated tooltip display.
 *
 * @interface TradeRectangleTooltipOptions
 * @property {number} [priority] - Tooltip priority (higher values take precedence when
 *   multiple elements are under the crosshair). Default: 10
 * @property {string} [customStyle] - Custom CSS styles to append to base tooltip styles.
 *   Use inline CSS format (e.g., "background: red; color: white;")
 * @property {boolean} [enabled] - Whether tooltips are enabled for this trade rectangle.
 *   Default: true
 * @property {string} [tooltipTemplate] - Custom HTML template for tooltip content.
 *   Supports placeholders like $$entry_price$$, $$exit_price$$, $$pnl$$, etc.
 *   If not provided, uses default tooltip format.
 *
 * @example
 * ```typescript
 * const options: TradeRectangleTooltipOptions = {
 *   priority: 15,
 *   enabled: true,
 *   tooltipTemplate: '<div>Trade: $$trade_type$$<br/>P&L: $$pnl$$</div>',
 *   customStyle: 'font-size: 12px; padding: 8px;'
 * };
 * ```
 */
export interface TradeRectangleTooltipOptions {
  /** Tooltip priority (higher = takes precedence) */
  priority?: number;
  /** Custom tooltip style CSS */
  customStyle?: string;
  /** Enable/disable tooltip */
  enabled?: boolean;
  /** Custom HTML template for tooltip content */
  tooltipTemplate?: string;
}

/**
 * Trade Rectangle Renderer - Canvas rendering layer for trade rectangles
 *
 * Implements IPrimitivePaneRenderer to handle the actual canvas drawing of
 * trade rectangles. This class is responsible for rendering filled rectangles
 * with borders using the HTML5 Canvas API in bitmap coordinate space.
 *
 * Architecture:
 * - Receives pre-calculated screen coordinates from TradeRectangleView
 * - Renders using useBitmapCoordinateSpace for pixel-perfect drawing
 * - Handles pixel ratio conversion for high-DPI displays
 * - Applies fill colors, borders, and opacity
 *
 * @class TradeRectangleRenderer
 * @implements {IPrimitivePaneRenderer}
 *
 * @remarks
 * This renderer only handles drawing - it does NOT:
 * - Calculate coordinates (done by TradeRectangleView)
 * - Handle hit testing (done by TradeRectanglePrimitive)
 * - Manage tooltips (done by TooltipManager)
 * - Render text labels (done by tooltip system)
 */
class TradeRectangleRenderer implements IPrimitivePaneRenderer {
  /** X coordinate of first corner (entry or exit) */
  private _x1: Coordinate | null;
  /** Y coordinate of first corner (entry or exit) */
  private _y1: Coordinate | null;
  /** X coordinate of second corner (entry or exit) */
  private _x2: Coordinate | null;
  /** Y coordinate of second corner (entry or exit) */
  private _y2: Coordinate | null;
  /** Rectangle fill color (hex or rgba) */
  private _fillColor: string;
  /** Rectangle border color (hex or rgba) */
  private _borderColor: string;
  /** Border width in pixels */
  private _borderWidth: number;
  /** Fill opacity (0.0 to 1.0) */
  private _opacity: number;

  /**
   * Creates a new TradeRectangleRenderer
   *
   * @param {Coordinate} x1 - X coordinate of first corner
   * @param {Coordinate} y1 - Y coordinate of first corner
   * @param {Coordinate} x2 - X coordinate of second corner
   * @param {Coordinate} y2 - Y coordinate of second corner
   * @param {string} fillColor - Fill color (hex or rgba format)
   * @param {string} borderColor - Border color (hex or rgba format)
   * @param {number} borderWidth - Border width in pixels
   * @param {number} opacity - Fill opacity from 0.0 (transparent) to 1.0 (opaque)
   */
  constructor(
    x1: Coordinate | null,
    y1: Coordinate | null,
    x2: Coordinate | null,
    y2: Coordinate | null,
    fillColor: string,
    borderColor: string,
    borderWidth: number,
    opacity: number,
  ) {
    this._x1 = x1;
    this._y1 = y1;
    this._x2 = x2;
    this._y2 = y2;
    this._fillColor = fillColor;
    this._borderColor = borderColor;
    this._borderWidth = borderWidth;
    this._opacity = opacity;
  }

  /**
   * Draw method (not used for rectangles)
   *
   * Required by IPrimitivePaneRenderer interface but not used.
   * Rectangles are drawn in drawBackground() to appear behind other elements.
   *
   * @param {any} _target - Rendering target (unused)
   */
  draw(_target: any) {
    // We use drawBackground for rectangles
  }

  /**
   * Draw the trade rectangle on the canvas background layer
   *
   * Renders the rectangle using bitmap coordinate space for pixel-perfect drawing.
   * Applies fill color with opacity and border with specified width.
   *
   * Drawing process:
   * 1. Validate coordinates are not null/undefined
   * 2. Convert to bitmap coordinates with pixel ratio
   * 3. Calculate rectangle bounds (left, top, width, height)
   * 4. Draw filled rectangle with opacity
   * 5. Draw border if border width > 0
   *
   * @param {any} target - Rendering target with useBitmapCoordinateSpace method
   *
   * @remarks
   * - Uses drawBackground to render behind other chart elements
   * - Text labels are NOT rendered here (handled by tooltip system)
   * - Returns early if coordinates are invalid or rectangle is too small
   */
  drawBackground(target: any) {
    // Step 1: Early return if coordinates are invalid
    // Coordinates can be null if conversion failed or undefined if not yet calculated
    const x1Coord = this._x1;
    const y1Coord = this._y1;
    const x2Coord = this._x2;
    const y2Coord = this._y2;
    if (
      x1Coord === null ||
      y1Coord === null ||
      x2Coord === null ||
      y2Coord === null ||
      x1Coord === undefined ||
      y1Coord === undefined ||
      x2Coord === undefined ||
      y2Coord === undefined
    ) {
      return;
    }

    // Step 2: Use bitmap coordinate space for pixel-perfect rendering
    // This ensures sharp rendering on high-DPI (Retina) displays
    target.useBitmapCoordinateSpace((scope: any) => {
      // Get 2D rendering context from the bitmap scope
      const ctx = scope.context;

      // Step 3: Convert logical coordinates to bitmap coordinates
      // Multiply by pixel ratio to handle high-DPI displays correctly
      const x1 = x1Coord * scope.horizontalPixelRatio;
      const y1 = y1Coord * scope.verticalPixelRatio;
      const x2 = x2Coord * scope.horizontalPixelRatio;
      const y2 = y2Coord * scope.verticalPixelRatio;

      // Step 4: Calculate rectangle bounds
      // Use Math.min/max to handle any corner being top-left or bottom-right
      const left = Math.min(x1, x2);
      const top = Math.min(y1, y2);
      const width = Math.abs(x2 - x1);
      const height = Math.abs(y2 - y1);

      // Step 5: Skip rendering if rectangle is too small (< 1 pixel)
      // Prevents rendering artifacts and improves performance
      if (width < 1 || height < 1) {
        return;
      }

      try {
        // Step 6: Draw filled rectangle with opacity
        // Set global alpha for transparency effect
        ctx.globalAlpha = this._opacity;
        ctx.fillStyle = this._fillColor;
        ctx.fillRect(left, top, width, height);

        // Step 7: Draw border if border width is specified
        // Border is drawn with full opacity for clear visibility
        if (this._borderWidth > 0) {
          ctx.globalAlpha = 1.0; // Full opacity for border
          ctx.strokeStyle = this._borderColor;
          // Scale border width by pixel ratio for consistent appearance
          ctx.lineWidth = this._borderWidth * scope.horizontalPixelRatio;
          ctx.strokeRect(left, top, width, height);
        }

        // Note: Text labels are rendered via tooltip system, not on canvas
        // This prevents overlapping text issues and allows for rich HTML formatting
      } finally {
        // Step 8: Reset global alpha to prevent affecting other drawings
        ctx.globalAlpha = 1.0;
      }
    });
  }
}

/**
 * Trade Rectangle View - Coordinate conversion layer
 *
 * Implements IPrimitivePaneView to handle coordinate conversion from
 * chart data space (time/price) to screen space (pixels). This class
 * acts as the bridge between trade data and visual rendering.
 *
 * Responsibilities:
 * - Convert trade times to X coordinates (timeToCoordinate)
 * - Convert trade prices to Y coordinates (priceToCoordinate)
 * - Validate coordinate conversion results
 * - Update coordinates when chart is panned/zoomed
 * - Create renderer with converted coordinates
 *
 * @class TradeRectangleView
 * @implements {IPrimitivePaneView}
 *
 * @remarks
 * This view layer separates coordinate math from rendering logic,
 * following the official TradingView primitive pattern.
 */
class TradeRectangleView implements IPrimitivePaneView {
  /** Reference to parent primitive for accessing chart and data */
  private _source: TradeRectanglePrimitive;
  /** Cached X coordinate of first corner (screen pixels) */
  private _x1: Coordinate | null = null;
  /** Cached Y coordinate of first corner (screen pixels) */
  private _y1: Coordinate | null = null;
  /** Cached X coordinate of second corner (screen pixels) */
  private _x2: Coordinate | null = null;
  /** Cached Y coordinate of second corner (screen pixels) */
  private _y2: Coordinate | null = null;

  /**
   * Creates a new TradeRectangleView
   *
   * @param {TradeRectanglePrimitive} source - Parent primitive containing trade data
   */
  constructor(source: TradeRectanglePrimitive) {
    this._source = source;
  }

  /**
   * Update coordinates by converting trade data to screen coordinates
   *
   * Called by Lightweight Charts when the view needs to be updated (pan, zoom,
   * resize, etc.). Converts trade times and prices to screen coordinates using
   * the chart's time scale and price scale.
   *
   * Conversion process:
   * 1. Get trade data, chart API, and series API from source
   * 2. Convert entry/exit times to X coordinates
   * 3. Convert entry/exit prices to Y coordinates
   * 4. Validate all conversions succeeded
   * 5. Cache coordinates for renderer
   *
   * @remarks
   * - Clears cached coordinates before converting so an off-screen rectangle
   *   cannot keep its previous position
   * - Returns after that reset when conversion fails
   * - Validates coordinates are finite numbers
   * - Uses direct coordinate conversion (not ChartCoordinateService)
   */
  update() {
    this.resetCoordinates();
    this.updateCoordinates();
  }

  /**
   * Convert trade times and prices into screen coordinates.
   *
   * Cached coordinates are cleared before any early return. A rectangle that
   * scrolls off screen therefore stops drawing instead of sticking in place.
   */
  updateCoordinates() {
    this.resetCoordinates();

    const data = this._source.data();
    const chart = this._source.chart();
    const series = this._source.series();

    if (!chart || !series || !data) {
      return;
    }

    try {
      const timeScale = chart.timeScale();
      let x1 = timeScale.timeToCoordinate(data.time1);
      let x2 = timeScale.timeToCoordinate(data.time2);
      const y1 = series.priceToCoordinate(data.price1);
      const y2 = series.priceToCoordinate(data.price2);

      if (y1 === null || y2 === null || !isFinite(y1) || !isFinite(y2)) {
        return;
      }

      // If one or both x coordinates are null, check if the trade spans the visible time range
      if (x1 === null || x2 === null) {
        const visibleRange = timeScale.getVisibleRange?.();
        if (visibleRange) {
          try {
            const visFrom = normalizeTime(visibleRange.from);
            const visTo = normalizeTime(visibleRange.to);
            const t1 = normalizeTime(data.time1);
            const t2 = normalizeTime(data.time2);
            const minT = Math.min(t1, t2);
            const maxT = Math.max(t1, t2);

            // If trade is completely outside the visible range, don't draw
            if (maxT < visFrom || minT > visTo) {
              return;
            }

            const width =
              (timeScale as any).width?.() ??
              chart.chartElement?.()?.clientWidth ??
              1000;

            x1 = clipTimeToX(t1, x1, visFrom, visTo, width) as any;
            x2 = clipTimeToX(t2, x2, visFrom, visTo, width) as any;
          } catch {
            return;
          }
        } else {
          return;
        }
      }

      if (x1 === null || x2 === null || !isFinite(x1) || !isFinite(x2)) {
        return;
      }

      this._x1 = x1;
      this._y1 = y1;
      this._x2 = x2;
      this._y2 = y2;
    } catch {
      return;
    }
  }

  /** Drop cached screen coordinates so the rectangle is not drawn. */
  private resetCoordinates() {
    this._x1 = null;
    this._y1 = null;
    this._x2 = null;
    this._y2 = null;
  }

  /**
   * Create renderer with current coordinates
   *
   * Called by Lightweight Charts to get the renderer for drawing.
   * Creates a new TradeRectangleRenderer with the current screen coordinates
   * and styling properties from the trade data.
   *
   * @returns {TradeRectangleRenderer} Renderer instance for canvas drawing
   */
  renderer() {
    const data = this._source.data();
    return new TradeRectangleRenderer(
      this._x1,
      this._y1,
      this._x2,
      this._y2,
      data.fillColor,
      data.borderColor,
      data.borderWidth,
      data.opacity,
    );
  }
}

/**
 * Trade Rectangle Primitive - Main primitive class for trade visualization
 *
 * Implements ISeriesPrimitive to provide interactive trade rectangle overlays
 * on Lightweight Charts. This class coordinates the view (coordinate conversion),
 * renderer (canvas drawing), and tooltip system (hover interactions).
 *
 * Architecture:
 * - Manages TradeRectangleView for coordinate conversion
 * - Provides hit testing for interactive tooltips
 * - Subscribes to chart events (crosshair, time scale changes)
 * - Integrates with TooltipManager for decoupled tooltip display
 * - Handles proper cleanup to prevent memory leaks
 *
 * Features:
 * - Event-driven coordinate updates on chart pan/zoom
 * - Interactive tooltip display on hover
 * - Template-based tooltip content
 * - Hit test tolerance for easier interaction
 * - Automatic retry logic for coordinate conversion
 * - Proper event listener cleanup
 *
 * @export
 * @class TradeRectanglePrimitive
 * @implements {ISeriesPrimitive}
 *
 * @example
 * ```typescript
 * const rectangleData: TradeRectangleData = {
 *   time1: 1704067200 as UTCTimestamp,
 *   time2: 1704153600 as UTCTimestamp,
 *   price1: 100.0,
 *   price2: 105.0,
 *   fillColor: 'rgba(76, 175, 80, 0.1)',
 *   borderColor: '#4CAF50',
 *   borderWidth: 2,
 *   opacity: 0.2,
 *   isProfitable: true,
 *   tradeId: 'TRADE-001'
 * };
 *
 * const tooltipOptions: TradeRectangleTooltipOptions = {
 *   enabled: true,
 *   priority: 10,
 *   tooltipTemplate: '<div>P&L: $$pnl$$</div>'
 * };
 *
 * const primitive = new TradeRectanglePrimitive(rectangleData, tooltipOptions);
 * series.attachPrimitive(primitive);
 * ```
 */
export class TradeRectanglePrimitive
  implements ISeriesPrimitive, TradeRectangleHoverTarget
{
  /** Trade rectangle data (entry/exit time/price, colors, etc.) */
  private _data: TradeRectangleData;
  /** Reference to chart API (set when primitive is attached) */
  private _chart: IChartApi | null = null;
  private _chartId: string = "default";
  /** Reference to series API (set when primitive is attached) */
  private _series: ISeriesApi<any> | null = null;
  /** View instance handling coordinate conversion */
  private _paneView: TradeRectangleView;
  /** Callback to request view update from Lightweight Charts */
  private _requestUpdate?: () => void;
  /** Time scale change event callback (stored for cleanup) */
  private _timeScaleCallback?: (() => void) | null;

  /** Unique identifier for this primitive instance */
  private _primitiveId: string;
  /** Tooltip configuration options */
  private _tooltipOptions: TradeRectangleTooltipOptions;

  /**
   * Creates a new TradeRectanglePrimitive
   *
   * @param {TradeRectangleData} data - Trade rectangle data with time/price bounds
   * @param {TradeRectangleTooltipOptions} [tooltipOptions] - Optional tooltip configuration
   */
  constructor(
    data: TradeRectangleData,
    tooltipOptions?: TradeRectangleTooltipOptions,
  ) {
    // Store trade data
    this._data = data;

    // Create view instance for coordinate conversion
    this._paneView = new TradeRectangleView(this);

    // Generate unique ID for tooltip system
    this._primitiveId = `trade-rect-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;

    // Merge provided options with defaults
    this._tooltipOptions = {
      priority: 10,
      enabled: true,
      customStyle: "",
      ...tooltipOptions,
    };
  }

  /**
   * Update all views (required by ISeriesPrimitive)
   *
   * Called by Lightweight Charts when the primitive needs to recalculate coordinates.
   * Triggers coordinate conversion in the view layer.
   */
  updateAllViews() {
    this._paneView.update();
  }

  /**
   * Get all pane views (required by ISeriesPrimitive)
   *
   * @returns {TradeRectangleView[]} Array containing the single pane view
   */
  paneViews() {
    return [this._paneView];
  }

  /**
   * Get unique primitive identifier
   *
   * Used by TooltipManager to track tooltip requests from this primitive.
   *
   * @returns {string} Unique primitive ID
   */
  getId(): string {
    return this._primitiveId;
  }

  /**
   * Entry, exit, and P&L used by tooltips.
   *
   * Prices come from entryPrice/exitPrice when present. P&L uses the supplied
   * value when it is present, including zero. Otherwise a short is
   * entry minus exit and a long is exit minus entry.
   */
  private tradeDisplayValues(): {
    entryPrice: number;
    exitPrice: number;
    tradeType: "long" | "short";
    pnl: number;
    pnlPercentage: number;
  } {
    const entryPrice = Number(
      this._data.entryPrice ?? this._data.entry_price ?? this._data.price1,
    );
    const exitPrice = Number(
      this._data.exitPrice ?? this._data.exit_price ?? this._data.price2,
    );
    const rawType = String(
      this._data.tradeType || this._data.trade_type || "long",
    ).toLowerCase();
    const tradeType = rawType === "short" ? "short" : "long";
    const directionalChange =
      tradeType === "short" ? entryPrice - exitPrice : exitPrice - entryPrice;
    const rawQty = this._data.quantity;
    const quantity =
      rawQty !== undefined && rawQty !== null && Number.isFinite(Number(rawQty))
        ? Number(rawQty)
        : 1;
    const directionalPnl = directionalChange * quantity;

    const providedPnl = this._data.pnl;
    const pnl =
      providedPnl !== undefined && providedPnl !== null
        ? Number(providedPnl)
        : directionalPnl;

    const providedPercentage =
      this._data.pnlPercentage !== undefined &&
      this._data.pnlPercentage !== null
        ? this._data.pnlPercentage
        : this._data.pnl_percentage;
    const pnlPercentage =
      providedPercentage !== undefined && providedPercentage !== null
        ? Number(providedPercentage)
        : entryPrice !== 0
          ? (directionalChange / entryPrice) * 100
          : 0;

    return { entryPrice, exitPrice, tradeType, pnl, pnlPercentage };
  }

  private createTooltipContent(): string {
    const display = this.tradeDisplayValues();

    // Case 1: Custom template provided - use template processor
    if (this._tooltipOptions.tooltipTemplate) {
      const templateData: TradeTemplateData = {
        ...this._data,
        tradeType: display.tradeType,
        entryPrice: display.entryPrice,
        exitPrice: display.exitPrice,
        pnl: display.pnl,
        pnlPercentage: display.pnlPercentage,
        quantity: this._data.quantity,
        notes: this._data.notes,
        tradeId: this._data.tradeId,
        entryTime: this._data.entryTime ?? this._data.time1,
        exitTime: this._data.exitTime ?? this._data.time2,
      };

      const result = TradeTemplateProcessor.processTemplate(
        this._tooltipOptions.tooltipTemplate,
        templateData,
      );

      return result.content;
    }

    // Case 2: No custom template - generate default tooltip
    const { entryPrice, exitPrice, tradeType, pnl, pnlPercentage } = display;
    const pnlPercent = pnlPercentage.toFixed(2);

    // Get profitability from backend data (required field)
    const isProfitable = this._data.isProfitable ?? false;
    const side = isProfitable ? "PROFIT" : "LOSS";
    const sideColor = isProfitable ? "#00ff88" : "#ff4444";
    const pnlColor = isProfitable ? "#00ff88" : "#ff4444";
    const tradeDirection = tradeType.toUpperCase();

    return `
      <div style="font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif;">
        <div style="
          color: ${sideColor};
          font-weight: bold;
          font-size: 10px;
          margin-bottom: 3px;
        ">
          ${tradeDirection} - ${side}
        </div>
        <div style="font-size: 10px; line-height: 1.3;">
          <div>Entry: $${entryPrice.toFixed(2)}</div>
          <div>Exit: $${exitPrice.toFixed(2)}</div>
          <div style="color: ${pnlColor}; font-weight: bold;">
            P&L: $${pnl >= 0 ? "+" : ""}${pnl.toFixed(2)} (${pnlPercent}%)
          </div>
        </div>
      </div>
    `;
  }

  /**
   * Create tooltip CSS style
   */
  /**
   * Create tooltip CSS styling
   *
   * Generates inline CSS for the tooltip with a modern dark theme.
   * Merges base styles with any custom styles from tooltip options.
   *
   * @private
   * @returns {string} CSS string for tooltip styling
   */
  private createTooltipStyle(): string {
    // Base styling with modern dark theme
    const baseStyle = `
      background: linear-gradient(135deg, rgba(30, 30, 40, 0.98), rgba(20, 20, 30, 0.98));
      border: 1px solid rgba(255, 255, 255, 0.15);
      border-radius: 6px;
      padding: 10px 12px;
      color: #ffffff;
      box-shadow: 0 4px 12px rgba(0, 0, 0, 0.4);
      backdrop-filter: blur(10px);
      white-space: nowrap;
      min-width: 180px;
    `;

    // Merge custom styles if provided
    return baseStyle + (this._tooltipOptions.customStyle || "");
  }

  /**
   * Hit test to check if mouse coordinates are inside the trade rectangle
   *
   * Called by Lightweight Charts to resolve what is under the cursor. A hit is
   * reported with the trade id (or this primitive's id when the trade has
   * none) as `externalId`, which surfaces as `hoveredInfo.objectId`.
   *
   * @param {number} x - Mouse X coordinate (pane pixels)
   * @param {number} y - Mouse Y coordinate (pane pixels)
   * @returns {PrimitiveHoveredItem | null} Hit result or null if not hit
   */
  hitTest(x: number, y: number): PrimitiveHoveredItem | null {
    if (!this.containsPoint(x, y)) {
      return null;
    }

    return {
      externalId: this.getHoverId(),
      zOrder: "normal",
      distance: 0,
      hitTestPriority: 0,
      itemType: "primitive",
    };
  }

  /**
   * Id reported as `externalId` from {@link hitTest}
   *
   * @returns {string} The trade id, or this primitive's id when the trade has none
   */
  getHoverId(): string {
    return this._data.tradeId || this._primitiveId;
  }

  /**
   * Check whether a pane-relative point is inside the trade rectangle
   *
   * Process:
   * 1. Validate chart/series and skip points in another pane
   * 2. Convert trade times/prices to screen coordinates
   * 3. Validate the coordinate conversion succeeded
   * 4. Calculate rectangle bounds (left, right, top, bottom)
   * 5. Add 2px tolerance buffer for easier interaction
   * 6. Check if (x, y) is within the expanded bounds
   *
   * @param {number} x - X coordinate (pane pixels)
   * @param {number} y - Y coordinate (pane pixels)
   * @param {number} [paneIndex] - Pane the point is in; skipped when undefined
   * @returns {boolean} True when the point is inside the rectangle
   *
   * @remarks
   * - Returns false if chart/series not available or coordinate conversion fails
   * - Silently catches and handles any conversion errors
   */
  containsPoint(x: number, y: number, paneIndex?: number): boolean {
    // Step 1: Validate chart and series are available, and the pane matches
    if (!this._chart || !this._series) {
      return false;
    }

    try {
      if (
        paneIndex !== undefined &&
        typeof this._series.getPane === "function" &&
        this._series.getPane().paneIndex() !== paneIndex
      ) {
        return false;
      }

      // Step 2: Convert trade data coordinates to screen coordinates
      const timeScale = this._chart.timeScale();
      let x1 = timeScale.timeToCoordinate(this._data.time1);
      let x2 = timeScale.timeToCoordinate(this._data.time2);
      const y1 = this._series.priceToCoordinate(this._data.price1);
      const y2 = this._series.priceToCoordinate(this._data.price2);

      // Step 3: Validate coordinate conversion succeeded
      if (y1 === null || y2 === null || !isFinite(y1) || !isFinite(y2)) {
        return false;
      }

      if (x1 === null || x2 === null) {
        const visibleRange = timeScale.getVisibleRange?.();
        if (visibleRange) {
          try {
            const visFrom = normalizeTime(visibleRange.from);
            const visTo = normalizeTime(visibleRange.to);
            const t1 = normalizeTime(this._data.time1);
            const t2 = normalizeTime(this._data.time2);
            const minT = Math.min(t1, t2);
            const maxT = Math.max(t1, t2);
            if (maxT < visFrom || minT > visTo) {
              return false;
            }
            const width =
              (timeScale as any).width?.() ??
              this._chart.chartElement?.()?.clientWidth ??
              1000;
            x1 = clipTimeToX(t1, x1, visFrom, visTo, width) as any;
            x2 = clipTimeToX(t2, x2, visFrom, visTo, width) as any;
          } catch {
            return false;
          }
        } else {
          return false;
        }
      }

      if (x1 === null || x2 === null || !isFinite(x1) || !isFinite(x2)) {
        return false;
      }

      // Step 4: Calculate rectangle bounds using min/max
      // This handles any corner orientation (top-left, bottom-right, etc.)
      const rectLeft = Math.min(x1, x2);
      const rectRight = Math.max(x1, x2);
      const rectTop = Math.min(y1, y2);
      const rectBottom = Math.max(y1, y2);

      // Step 5: Add tolerance buffer for easier mouse interaction
      // 2px buffer makes it easier to hover over thin rectangles
      const tolerance = 2;
      const expandedLeft = rectLeft - tolerance;
      const expandedRight = rectRight + tolerance;
      const expandedTop = rectTop - tolerance;
      const expandedBottom = rectBottom + tolerance;

      // Step 6: Check if coordinates fall within expanded bounds
      return (
        x >= expandedLeft &&
        x <= expandedRight &&
        y >= expandedTop &&
        y <= expandedBottom
      );
    } catch {
      // Silently handle any errors during hit testing
      return false;
    }
  }

  /**
   * Show this trade's tooltip at the cursor position
   *
   * Called by the shared trade rectangle hover handler when the cursor is over
   * this rectangle.
   *
   * @param {{ x: number; y: number }} position - Cursor position in pane pixels
   */
  showTooltip(position: { x: number; y: number }): void {
    if (!this._tooltipOptions.enabled) {
      return;
    }

    try {
      TooltipManager.getInstance().requestTooltip({
        source: this._primitiveId,
        chartId: this._chartId,
        priority: this._tooltipOptions.priority || 10,
        content: this.createTooltipContent(),
        style: this.createTooltipStyle(),
        position,
        cssClasses: ["trade-tooltip"],
      });
    } catch (error) {
      logger.warn(
        "Failed to show trade rectangle tooltip",
        "TradeRectanglePrimitive",
        error,
      );
      this.hideTooltip();
    }
  }

  /**
   * Hide this trade's tooltip
   */
  hideTooltip(): void {
    TooltipManager.getInstance().hideTooltip(this._primitiveId);
  }

  /**
   * Lifecycle: Primitive attached to series
   *
   * Called by Lightweight Charts when this primitive is attached to a series.
   * Sets up chart/series references and subscribes to chart events for
   * coordinate updates and tooltip interactions.
   *
   * Event subscriptions:
   * - Time scale changes (for coordinate re-calculation on pan/zoom)
   * - Shared per-chart hover handler (for tooltip display on hover)
   *
   * @param {{ chart: IChartApi; series: ISeriesApi<any>; requestUpdate: () => void }} params
   *   - chart: Chart API reference
   *   - series: Series API reference
   *   - requestUpdate: Callback to request view update
   *
   * @remarks
   * - Stores callbacks for cleanup in detached()
   * - Triggers initial coordinate calculation
   */
  attached({
    chart,
    series,
    requestUpdate,
  }: {
    chart: IChartApi;
    series: ISeriesApi<any>;
    requestUpdate: () => void;
  }) {
    // Step 1: Store API references
    this._chart = chart;
    this._series = series;
    this._requestUpdate = requestUpdate;

    // Step 2: Register chart with coordinate service for consistency
    // This ensures all coordinate conversions use the same service
    const coordinateService = ChartCoordinateService.getInstance();
    const chartId = chart.chartElement()?.id || "default";
    this._chartId = chartId;
    coordinateService.registerChart(chartId, chart);

    // Step 3: Subscribe to chart events for automatic coordinate updates
    try {
      // Step 3a: Create time scale change callback
      // This triggers coordinate recalculation when user pans or zooms
      this._timeScaleCallback = () => {
        this._requestUpdate?.();
      };

      // Step 3b: Subscribe to chart events
      // Store callbacks for cleanup in detached()
      chart
        .timeScale()
        .subscribeVisibleTimeRangeChange(this._timeScaleCallback);
      registerTradeRectangleHover(chart, this);
    } catch (error) {
      logger.error(
        "Failed to attach trade rectangle primitive",
        "TradeRectanglePrimitive",
        error,
      );
    }

    // Step 4: Request initial coordinate calculation
    this._requestUpdate();
  }

  /**
   * Lifecycle: Primitive detached from series
   *
   * Called by Lightweight Charts when this primitive is detached from a series.
   * Performs cleanup to prevent memory leaks:
   * - Hides any active tooltips
   * - Unsubscribes from chart events
   * - Clears API references
   *
   * @remarks
   * - Critical for preventing memory leaks
   * - Errors during cleanup are logged but don't throw
   * - Nulls out all callbacks and references
   */
  detached() {
    // Step 1: Hide any active tooltips
    // This prevents orphaned tooltips from staying visible after primitive is removed
    TooltipManager.getInstance().hideTooltip(this._primitiveId);

    // Step 2: Unsubscribe from time scale events (pan/zoom)
    if (this._chart && this._timeScaleCallback) {
      try {
        this._chart
          .timeScale()
          .unsubscribeVisibleTimeRangeChange(this._timeScaleCallback);
        this._timeScaleCallback = null;
      } catch (error) {
        // Log error but continue cleanup - don't let one failure stop the rest
        logger.error(
          "Failed to unsubscribe from time scale events",
          "TradeRectanglePrimitive",
          error,
        );
      }
    }

    // Step 3: Leave the shared hover handler (hover tooltips)
    if (this._chart) {
      try {
        unregisterTradeRectangleHover(this._chart, this);
      } catch (error) {
        // Log error but continue cleanup
        logger.error(
          "Failed to unsubscribe from crosshair events",
          "TradeRectanglePrimitive",
          error,
        );
      }
    }

    // Step 4: Clear all references to allow garbage collection
    // This prevents memory leaks by breaking any circular references
    this._chart = null;
    this._series = null;
    this._requestUpdate = undefined;
  }

  /**
   * Get trade rectangle data
   *
   * @returns {TradeRectangleData} The trade data for this rectangle
   */
  data(): TradeRectangleData {
    return this._data;
  }

  /**
   * Get chart API reference
   *
   * @returns {IChartApi | null} Chart API or null if not attached
   */
  chart(): IChartApi | null {
    return this._chart;
  }

  /**
   * Get series API reference
   *
   * @returns {ISeriesApi<any> | null} Series API or null if not attached
   */
  series(): ISeriesApi<any> | null {
    return this._series;
  }

  /**
   * Update trade rectangle data
   *
   * Updates the trade data and requests a view update to reflect the changes.
   * Merges new data with existing data, allowing partial updates.
   *
   * @param {Partial<TradeRectangleData>} newData - Partial trade data to update
   *
   * @example
   * ```typescript
   * // Update only colors to reflect new profitability
   * primitive.updateData({
   *   fillColor: 'rgba(76, 175, 80, 0.1)',
   *   borderColor: '#4CAF50',
   *   isProfitable: true
   * });
   * ```
   */
  updateData(newData: Partial<TradeRectangleData>) {
    // Merge new data with existing data
    this._data = { ...this._data, ...newData };

    // Request view update to recalculate coordinates and redraw
    if (this._requestUpdate) {
      this._requestUpdate();
    }
  }
}

/**
 * Factory function for creating trade rectangle primitives
 *
 * Converts an array of trade data into TradeRectanglePrimitive instances
 * with appropriate styling based on profitability. This is a convenience
 * function for bulk creation of trade rectangles.
 *
 * Process:
 * 1. For each trade, calculate profitability
 * 2. Apply colors based on profit/loss
 * 3. Create TradeRectangleData with all required fields
 * 4. Instantiate TradeRectanglePrimitive with data and tooltip options
 *
 * @export
 * @param {Array<TradeInput>} trades - Array of trade objects with entry/exit data
 * @param {TradeRectangleTooltipOptions} [tooltipOptions] - Optional tooltip configuration
 * @returns {TradeRectanglePrimitive[]} Array of primitives ready to attach to series
 *
 * @example
 * ```typescript
 * const trades = [
 *   {
 *     entryTime: '2024-01-01',
 *     exitTime: '2024-01-02',
 *     entryPrice: 100,
 *     exitPrice: 105,
 *     isProfitable: true
 *   }
 * ];
 *
 * const primitives = createTradeRectanglePrimitives(trades, {
 *   enabled: true,
 *   priority: 10
 * });
 *
 * primitives.forEach(p => series.attachPrimitive(p));
 * ```
 */
export function createTradeRectanglePrimitives(
  trades: Array<{
    entryTime: string | UTCTimestamp;
    exitTime?: string | UTCTimestamp;
    entryPrice: number;
    exitPrice: number;
    fillColor?: string;
    borderColor?: string;
    borderWidth?: number;
    opacity?: number;
    label?: string;
  }>,
  chartData?: any[],
  tooltipOptions?: TradeRectangleTooltipOptions,
): TradeRectanglePrimitive[] {
  const primitives: TradeRectanglePrimitive[] = [];

  trades.forEach((trade) => {
    // Parse times
    let time1: UTCTimestamp;
    let time2: UTCTimestamp;

    if (typeof trade.entryTime === "string") {
      time1 = Math.floor(
        new Date(trade.entryTime).getTime() / 1000,
      ) as UTCTimestamp;
    } else {
      time1 = trade.entryTime;
    }

    if (trade.exitTime) {
      if (typeof trade.exitTime === "string") {
        time2 = Math.floor(
          new Date(trade.exitTime).getTime() / 1000,
        ) as UTCTimestamp;
      } else {
        time2 = trade.exitTime;
      }
    } else if (chartData && chartData.length > 0) {
      // Use last available time for open trades
      const lastTime = chartData[chartData.length - 1]?.time;
      if (lastTime) {
        time2 =
          typeof lastTime === "string"
            ? (Math.floor(new Date(lastTime).getTime() / 1000) as UTCTimestamp)
            : lastTime;
      } else {
        return; // Skip if no exit time available
      }
    } else {
      return; // Skip if no exit time available
    }

    const rectangleData: TradeRectangleData = {
      time1,
      time2,
      price1: trade.entryPrice,
      price2: trade.exitPrice,
      fillColor: trade.fillColor || "rgba(0, 150, 136, 0.2)",
      borderColor: trade.borderColor || "rgb(0, 150, 136)",
      borderWidth: trade.borderWidth || 1,
      opacity: trade.opacity || 0.2,
      label: trade.label,
    };

    primitives.push(new TradeRectanglePrimitive(rectangleData, tooltipOptions));
  });

  return primitives;
}
