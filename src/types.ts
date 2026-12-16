/**
 * 共享类型：OSM / Overpass 原始数据、地图模型、选择栈与场景。
 * 只包含类型声明，编译后不产生任何运行时代码。
 */

export interface LatLon {
  lat: number;
  lon: number;
}

/** 地图场景：查询中心 + 半径 */
export interface Scene extends LatLon {
  radius: number;
}

export type LonLat = [number, number];

/* ---------------- 原始数据（Overpass JSON 及其紧凑存储格式） ---------------- */

export interface OsmPoint {
  lat: number;
  lon: number;
}

export interface RawMemberObject {
  type?: string;
  ref: number;
  role?: string;
  lat?: number;
  lon?: number;
  geometry?: OsmPoint[];
}

/** 紧凑成员：['n', ref] / ['w', ref] / ['w', ref, 扁平微度整数几何] */
export type CompactMemberTuple = ['n' | 'w', number] | ['n' | 'w', number, number[]];

export type RawMember = RawMemberObject | CompactMemberTuple;

export interface RawElement {
  type: string; // 'node' | 'way' | 'relation'
  id: number;
  lat?: number;
  lon?: number;
  center?: { lat?: number; lon?: number };
  tags?: Record<string, string | undefined>;
  members?: RawMember[];
  geometry?: OsmPoint[];
}

export interface RawData {
  elements: RawElement[];
  osm3s?: { timestamp_osm_base?: string };
  remark?: string;
}

/** 全城数据规模摘要 */
export interface RawSummary {
  stopCount: number;
  lineCount: number;
  routeCount: number;
}

/* ---------------- 模型 ---------------- */

/** 半径内的站点 */
export interface Stop extends LatLon {
  key: string;
  name: string;
  dist: number;
  inRadius: boolean;
  lines: string[];
}

/** 关系成员里的站点（可能不在半径内、可能没有名字） */
export interface MemberStop extends LatLon {
  key: string;
  name: string;
  dist: number;
  inRadius: boolean;
  named: boolean;
}

/** 全程站点（按行驶顺序，带投影位置与是否落在已绘轨迹上） */
export interface AlongStop extends MemberStop {
  pathDist: number;
  drawn: boolean;
}

/** 跨区域合并后的站点索引条目（沿途站点会带 lineKey） */
export interface StopInfo {
  key: string;
  name: string;
  lat: number;
  lon: number;
  dist: number;
  inRadius: boolean;
  lines?: string[];
  lineKey?: string;
  named?: boolean;
  pathDist?: number;
  drawn?: boolean;
}

export interface LineDir {
  relId: number;
  dir: string;
  from: string;
  to: string;
  segCount: number;
  stopKeys: string[];
  /** 该方向在 line.segments 里的段范围 [start, end)；null 表示没有可画几何 */
  segRange: [number, number] | null;
  allStops: AlongStop[];
}

export interface Line {
  key: string;
  ref: string;
  badge: string;
  title: string;
  names: string[];
  dirs: LineDir[];
  segments: LonLat[][];
  wayIds: Set<string>;
  stopKeySet: Set<string>;
  stopKeys: string[];
  relIds: number[];
  color: string;
  /** 同名双向站台去重后的展示站点（main.makeRecord 填） */
  displayStopKeys: string[];
  /** 屏幕像素并排偏移 [dx, dy]（offsets.assignOffsets 填） */
  offset: [number, number];
  /** 集束 / 绕行烘焙后的渲染几何（bundling.bundleModel 填） */
  renderSegments?: LonLat[][];
}

export interface ModelStats {
  stopCount: number;
  lineCount: number;
  routeCount: number;
  segmentCount: number;
  pointCount: number;
}

export interface Model {
  center: LatLon;
  radius: number;
  stops: Stop[];
  lines: Line[];
  /** 数据里是否带了半径外站点（= 新版查询的完整沿途站点） */
  hasFullStopData: boolean;
  stats: ModelStats;
}

/* ---------------- 选择 ---------------- */

export interface SelectionItem {
  kind: 'line' | 'stop';
  key: string;
  /** 站点条目记录坐标，用于推导它是否在当前生效范围外 */
  lat?: number;
  lon?: number;
}

export interface Anchor {
  key: string;
  kind: 'origin' | 'stop';
  center: LatLon;
  radius: number;
  stopKey?: string;
}
