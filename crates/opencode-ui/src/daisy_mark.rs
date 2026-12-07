//! Daisy Bloom's mark: the Daisy flower head (`~/dev/daisy/daisy-meadow/web/public/favicon.svg`),
//! six petals and a centre drawn as vector paths on a `canvas`, so it is crisp at any zoom.
//! Fork-owned: the app icon draws the same geometry (`apps/desktop/assets/icon/daisy_art.py`).

use rune::{Color, El, Path, Shape, ShapeGradient, canvas};

/// The flower's view box, in the SVG's units.
const VIEW: [f32; 2] = [122.0, 110.0];

/// Each petal: centre x, y and rotation in degrees, which of the three fills it takes, and the
/// start and end of its fade (the fill to 15% opacity), if it fades, in the petal's own units.
type Petal = (f32, f32, f32, usize, Option<([f32; 2], [f32; 2])>);
const PETALS: [Petal; 6] = [
    (97.7, 58.4, 5.4, 0, Some(([-10.4, 12.6], [11.5, -13.8]))),
    (76.2, 86.8, 71.7, 1, None),
    (39.1, 83.5, 132.8, 2, Some(([-3.7, 15.1], [4.4, -18.1]))),
    (23.3, 52.3, -179.7, 0, None),
    (48.8, 22.5, -112.3, 1, Some(([-6.6, 15.9], [6.5, -15.6]))),
    (84.5, 24.8, -48.1, 2, None),
];

/// One petal's outline, centred on the origin and pointing along x: start, then three-point
/// cubic segments.
const OUTLINE: [[f32; 2]; 13] = [
    [-22.5, 0.0],
    [-13.5, -9.0],
    [-10.0, -14.2],
    [0.0, -14.2],
    [10.0, -14.2],
    [13.5, -9.0],
    [22.5, 0.0],
    [13.5, 9.0],
    [10.0, 14.2],
    [0.0, 14.2],
    [-10.0, 14.2],
    [-13.5, 9.0],
    [-22.5, 0.0],
];

/// The centre disc, filled with the third fill.
const CENTRE: ([f32; 2], f32) = ([60.5, 54.0], 8.6);

/// The petals' own colours: coral, blue and yellow, as Daisy Chat and Daisy Meadow draw them.
pub fn brand() -> [Color; 3] {
    ["#e48a7a", "#4f8eb3", "#eab65d"].map(|h| rune::color::hex(h).unwrap_or(Color::BLACK))
}

/// The flower with its coral, blue and yellow parts filled by `fills`, `side` points wide. One
/// colour for all three draws it monochrome; the fading petals still fade.
pub fn daisy_mark(side: f32, fills: [Color; 3]) -> El {
    let k = side / VIEW[0];
    let mut shape = Shape::new();
    for (cx, cy, deg, fill, fade) in PETALS {
        let (sin, cos) = deg.to_radians().sin_cos();
        let at = |[x, y]: [f32; 2]| [k * (cx + x * cos - y * sin), k * (cy + x * sin + y * cos)];
        let mut path = Path::new().move_to(at(OUTLINE[0]));
        for c in OUTLINE[1..].chunks(3) {
            path = path.cubic_to(at(c[0]), at(c[1]), at(c[2]));
        }
        let color = fills[fill];
        shape = match fade {
            Some((from, to)) => shape.fill_path_gradient(&path.close(), ShapeGradient::linear(at(from), at(to), [(0.0, color), (1.0, color.alpha(0.15 * color.a))])),
            None => shape.fill_path(&path.close(), color),
        };
    }
    let ([cx, cy], r) = CENTRE;
    let disc: Vec<[f32; 2]> = (0..48).map(|i| (i as f32 / 48.0 * std::f32::consts::TAU).sin_cos()).map(|(s, c)| [k * (cx + r * c), k * (cy + r * s)]).collect();
    shape = shape.fill(disc, fills[2]);
    // A picture: right to left doesn't mirror it.
    canvas(shape).size(side, k * VIEW[1]).dir(rune::Direction::Ltr).a11y_hidden()
}
