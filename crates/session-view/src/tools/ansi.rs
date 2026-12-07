//! Daisy Bloom: a shell's output keeps its terminal colours, as Pi's terminal shows them. Official
//! strips every escape (`tools/ansi.ts`); here SGR colour, bold and dim become [`Span`]s in the
//! theme's own colours, and every other escape is still stripped ([`super::plain::clean`]).

use rune::{Color, Span};

use crate::palette::Pal;

/// `raw` without its escapes, and the spans that paint what its SGR sequences coloured.
pub fn colored(p: &Pal, raw: &str) -> (String, Vec<Span>) {
    let (mut out, mut spans, mut pen) = (String::with_capacity(raw.len()), Vec::new(), Pen::default());
    let (mut from, mut at) = (0, 0);
    while let Some(i) = raw[at..].find("\u{1b}[") {
        let start = at + i;
        let params = &raw[start + 2..];
        let n = params.bytes().take_while(|b| b.is_ascii_digit() || *b == b';').count();
        at = start + 2;
        if params.as_bytes().get(n) != Some(&b'm') {
            continue;
        }
        paint(p, &mut out, &mut spans, pen, &raw[from..start]);
        pen.apply(p, &params[..n]);
        from = start + 2 + n + 1;
        at = from;
    }
    paint(p, &mut out, &mut spans, pen, &raw[from..]);
    (out, spans)
}

fn paint(p: &Pal, out: &mut String, spans: &mut Vec<Span>, pen: Pen, piece: &str) {
    let start = out.len();
    out.push_str(&super::plain::clean(piece));
    let color = pen.fg.or(pen.dim.then_some(p.faint));
    if out.len() == start || (color.is_none() && !pen.bold) {
        return;
    }
    let mut span = Span::new(start, out.len());
    if let Some(c) = color {
        span = span.color(c);
    }
    spans.push(if pen.bold { span.bold() } else { span });
}

/// What the SGR sequences so far set.
#[derive(Clone, Copy, Default)]
struct Pen {
    fg: Option<Color>,
    bold: bool,
    dim: bool,
}

impl Pen {
    fn apply(&mut self, p: &Pal, params: &str) {
        if params.is_empty() {
            *self = Pen::default();
            return;
        }
        let mut codes = params.split(';').map(|c| c.parse::<u16>().unwrap_or(0));
        while let Some(code) = codes.next() {
            match code {
                0 => *self = Pen::default(),
                1 => self.bold = true,
                2 => self.dim = true,
                22 => (self.bold, self.dim) = (false, false),
                30..=37 => self.fg = Some(base(p, code - 30)),
                90..=97 => self.fg = Some(base(p, code - 90)),
                39 => self.fg = None,
                38 => self.fg = extended(p, &mut codes),
                48 => _ = extended(p, &mut codes),
                _ => {}
            }
        }
    }
}

/// The eight terminal colours in the theme's: red the danger colour, green success, and so on.
fn base(p: &Pal, i: u16) -> Color {
    match i {
        0 => p.muted,
        1 => p.danger,
        2 => p.success,
        3 => p.warning,
        4 => p.info,
        5 => p.syntax.keyword,
        6 => p.syntax.constant,
        _ => p.text,
    }
}

/// `38;5;N` (the 256-colour table) or `38;2;R;G;B`.
fn extended(p: &Pal, codes: &mut impl Iterator<Item = u16>) -> Option<Color> {
    match codes.next()? {
        5 => {
            let n = codes.next()?;
            match n {
                0..=15 => Some(base(p, n % 8)),
                16..=231 => {
                    let level = |v: u16| if v == 0 { 0 } else { 55 + 40 * v };
                    let n = n - 16;
                    rgb(p, level(n / 36), level(n / 6 % 6), level(n % 6))
                }
                _ => {
                    let v = 8 + 10 * (n.min(255) - 232);
                    rgb(p, v, v, v)
                }
            }
        }
        2 => {
            let (r, g, b) = (codes.next()?, codes.next()?, codes.next()?);
            rgb(p, r, g, b)
        }
        _ => None,
    }
}

fn rgb(p: &Pal, r: u16, g: u16, b: u16) -> Option<Color> {
    Some(rune::color::hex(&format!("#{:02x}{:02x}{:02x}", r.min(255), g.min(255), b.min(255))).unwrap_or(p.text))
}
