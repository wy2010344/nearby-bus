/**
 * 城市级公交数据范围。
 *
 * 一个城市的站点和线路关系只下载一次，之后当前位置、半径、选点都在这份数据里本地筛选，
 * 不再逐次请求 Overpass；只有用户点“更新数据”时才重新拉取。
 * bbox 是城区范围（南、西、北、东），不是行政区全境——远郊和跨城线路不在其中。
 */

export type BBox = [number, number, number, number];

export interface City {
  id: string;
  label: string;
  bbox: BBox;
  center: [number, number];
}

export const CITIES: readonly City[] = [
  { id: 'kunming', label: '昆明', bbox: [24.78, 102.48, 25.28, 102.98], center: [25.0365, 102.713] },
  { id: 'beijing', label: '北京', bbox: [39.72, 116.10, 40.15, 116.70], center: [39.8994, 116.3956] },
  { id: 'shanghai', label: '上海', bbox: [30.92, 121.18, 31.48, 121.94], center: [31.2304, 121.4737] },
  { id: 'guangzhou', label: '广州', bbox: [22.88, 113.08, 23.48, 113.65], center: [23.1252, 113.2694] },
  { id: 'chengdu', label: '成都', bbox: [30.42, 103.82, 30.92, 104.38], center: [30.657, 104.0658] },
  { id: 'chongqing', label: '重庆', bbox: [29.32, 106.28, 29.84, 106.72], center: [29.5571, 106.577] },
];

export function cityById(id: string): City | null {
  return CITIES.find((c) => c.id === id) || null;
}

/** 经纬度落在哪个城市的城区范围内；不在任何范围内时回退到“按点实时查询” */
export function findCity(lat: number, lon: number): City | null {
  for (const city of CITIES) {
    const [s, w, n, e] = city.bbox;
    if (lat >= s && lat <= n && lon >= w && lon <= e) return city;
  }
  return null;
}
