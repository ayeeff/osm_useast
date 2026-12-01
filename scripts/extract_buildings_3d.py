#!/usr/bin/env python3
"""
Extract 3D building footprints + heights from a city .osm.pbf file
and write a GeoJSON FeatureCollection to buildings-3d.json.

=============================================================================
DATA-TRUST GUARDRAILS — NO FABRICATED GEOMETRY
=============================================================================
Previously, when a building had no trustworthy OSM `height`/`building:height`
AND no sane `building:levels`, `procedural_height()` SYNTHESIZED a tall tower
(24–240 m, ~1/6 of the time; e.g. an Amsterdam houseboat became
height=144.1, levels=45). That fabrication is what made extruded-3D grow
phantom skyscrapers in low-rise cities. It has been REMOVED.

A heightless building now gets a modest flat default (DEFAULT_H), never a
made-up height. (This also honors "no AI-hallucinated ... always ground
truth" — we never invent geometry.)

Rules:
  - trust explicit OSM `height` / `building:height` only if 0 < h < MAX_REAL_H
    (units stripped: m/metre(s)/ft/feet/'/"; non-numeric rejected);
  - else `building:levels * METRES_PER_LEVEL` if 1 <= levels <= MAX_LEVELS;
  - else DEFAULT_H;
  - clamp final height to [MIN_H, MAX_REAL_H];
  - `min_height`/`building:min_height` (or `building:min_level*3.2`) kept only
    if 0 <= min_height < height, else 0;
  - `levels` output capped to [1, MAX_LEVELS]; a value is synthesized only as
    a SECONDARY estimate (round(height/3.2)), never to inflate height;
  - drop non-building `kind`s (roof/shed/carport/garage/parking/kiosk/hut/
    houseboat/boathouse/ruins/collapsed/construction/no/shelter/toilets/
    stand/grandstand/parking_space/parking_garage/terrace/greenhouse/service/
    train/tram/boat/ship/container/aircraft/...) and `building=no`;
  - emit ONLY clean fields.
=============================================================================
"""

import argparse
import json
import math
import re
import sys
import osmium

MIN_H = 3.0
DEFAULT_H = 13.0
MAX_REAL_H = 600.0
MAX_LEVELS = 200
METRES_PER_LEVEL = 3.2

NOT_BUILDING = {
    'roof', 'shed', 'carport', 'garage', 'garages', 'parking', 'kiosk', 'hut',
    'houseboat', 'boathouse', 'ruins', 'collapsed', 'construction', 'no',
    'shelter', 'toilets', 'stand', 'grandstand', 'parking_space',
    'parking_garage', 'terrace', 'greenhouse', 'service', 'train', 'tram',
    'boat', 'ship', 'container', 'aircraft', 'hangar', 'storage_tank',
    'water_tower', 'silo', 'parking_entrance',
}


def parse_height(val):
    if not val:
        return None
    s = str(val).strip().lower()
    if not s:
        return None
    m = re.match(r'^([0-9]+(?:\.[0-9]+)?)\s*(m|meter|meters|metre|metres|ft|feet|\'|")?$', s)
    if not m:
        m2 = re.search(r'([0-9]+(?:\.[0-9]+)?)', s)
        if not m2:
            return None
        num = float(m2.group(1))
        return num if num > 0 else None
    num = float(m.group(1))
    unit = m.group(2) or 'm'
    if unit in ('ft', 'feet', "'"):
        num *= 0.3048
    elif unit == '"':
        num *= 0.0254
    if not math.isfinite(num):
        return None
    return num if num > 0 else None


def parse_levels(val):
    if not val:
        return None
    m = re.search(r'([0-9]+(?:\.[0-9]+)?)', str(val))
    if not m:
        return None
    num = float(m.group(1))
    if not math.isfinite(num) or num <= 0:
        return None
    return num


class BuildingHandler(osmium.SimpleHandler):
    def __init__(self):
        super().__init__()
        self.features = []
        self.with_height = 0
        self.max_height = 0.0
        self.dropped_nonbuilding = 0

    def area(self, a):
        tags = a.tags
        b_tag = tags.get('building')
        if not b_tag or b_tag == 'no':
            return

        kind = b_tag.strip().lower()
        if kind in NOT_BUILDING:
            self.dropped_nonbuilding += 1
            return

        # ---- height (metres) -------------------------------------------
        h = parse_height(tags.get('height')) or parse_height(tags.get('building:height'))
        levels = parse_levels(tags.get('building:levels'))

        levels_ok = levels is not None and 1 <= levels <= MAX_LEVELS
        if h is not None and 0 < h < MAX_REAL_H:
            final_h = round(h, 1)
            self.with_height += 1
        elif levels_ok:
            final_h = round(levels * METRES_PER_LEVEL, 1)
        else:
            final_h = DEFAULT_H                      # NOT a fabricated tower
        final_h = max(MIN_H, min(MAX_REAL_H, final_h))
        if final_h > self.max_height:
            self.max_height = final_h

        # ---- base (metres) ---------------------------------------------
        min_h = parse_height(tags.get('min_height')) or parse_height(tags.get('building:min_height'))
        if min_h is None:
            min_lvl = parse_levels(tags.get('building:min_level'))
            if min_lvl is not None:
                min_h = round(min_lvl * METRES_PER_LEVEL, 1)
        if min_h is None or min_h < 0 or min_h >= final_h:
            min_h = 0.0
        min_h = round(min_h, 1)

        # ---- levels (secondary estimate; never inflates height) --------
        if levels_ok:
            final_levels = int(round(levels))
        else:
            final_levels = max(1, int(round(final_h / METRES_PER_LEVEL)))
        final_levels = max(1, min(MAX_LEVELS, final_levels))

        try:
            outer_rings = list(a.outer_rings())
        except Exception:
            return
        if not outer_rings:
            return

        for ring in outer_rings:
            coords = []
            for node in ring:
                if not node.location.valid():
                    continue
                coords.append([round(node.lon, 6), round(node.lat, 6)])
            if len(coords) < 4:
                continue
            if coords[0] != coords[-1]:
                coords.append(coords[0])

            props = {
                'height': final_h,
                'min_height': min_h,
                'levels': final_levels,
            }
            if kind != 'yes':
                props['kind'] = kind
            year = tags.get('start_date') or tags.get('year_built') or tags.get('building:year_built')
            if year:
                ynum = re.search(r'([0-9]{4})', str(year))
                if ynum:
                    props['year_built'] = int(ynum.group(1))
            hn = tags.get('addr:housenumber')
            if hn:
                props['addr_housenumber'] = hn
            st = tags.get('addr:street')
            if st:
                props['addr_street'] = st

            self.features.append({
                'type': 'Feature',
                'geometry': {'type': 'Polygon', 'coordinates': [coords]},
                'properties': props,
            })
            break  # primary outer ring per building area


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--pbf', required=True)
    parser.add_argument('--out', required=True)
    parser.add_argument('--city', default='city')
    args = parser.parse_args()

    handler = BuildingHandler()
    handler.apply_file(args.pbf, locations=True, idx='flex_mem')

    fc = {'type': 'FeatureCollection', 'features': handler.features}
    with open(args.out, 'w', encoding='utf-8') as f:
        json.dump(fc, f, separators=(',', ':'))

    print(
        f"[{args.city}] Wrote {len(handler.features)} buildings "
        f"({handler.with_height} with real OSM height, max {handler.max_height}m, "
        f"{handler.dropped_nonbuilding} non-building dropped) -> {args.out}"
    )


if __name__ == '__main__':
    main()
