# Bundled theme fonts

Six SIL Open Font License 1.1 fonts that themes can name. Each one is a Latin-only, variable WOFF2 file (every weight, no italics), served by the console from `/fonts/<file>` so the page's `font-src 'self'` rule is kept. The Default theme loads none of them.

A Latin subset is a Modified Version under the OFL, so each font ships with its copyright line and the full OFL 1.1 text in the `-OFL.txt` file beside it. None of the six declares a Reserved Font Name. The fonts stay under the OFL; the rest of Plan2Code is Apache 2.0.

| Font | File | Source | Pinned at | Bytes | License |
| --- | --- | --- | --- | --- | --- |
| Atkinson Hyperlegible Next | `atkinson-hyperlegible-next.woff2` | [googlefonts/atkinson-hyperlegible-next](https://github.com/googlefonts/atkinson-hyperlegible-next), `fonts/variable/AtkinsonHyperlegibleNext[wght].ttf` | commit `7925f50f` | 32,820 | `atkinson-hyperlegible-next-OFL.txt` |
| Nunito | `nunito.woff2` | [googlefonts/nunito](https://github.com/googlefonts/nunito), `fonts/variable/Nunito[wght].ttf` | commit `8c6a9bb9` | 38,992 | `nunito-OFL.txt` |
| Fraunces | `fraunces.woff2` | [undercasetype/Fraunces](https://github.com/undercasetype/Fraunces), `fonts/Fraunces[SOFT,WONK,opsz,wght].ttf` | tag `1.000` | 64,092 | `fraunces-OFL.txt` |
| JetBrains Mono | `jetbrains-mono.woff2` | [JetBrains/JetBrainsMono](https://github.com/JetBrains/JetBrainsMono), `fonts/variable/JetBrainsMono[wght].ttf` | tag `v2.304` | 47,016 | `jetbrains-mono-OFL.txt` |
| Archivo | `archivo.woff2` | [Omnibus-Type/Archivo](https://github.com/Omnibus-Type/Archivo); copied from `docs/fonts/archivo-latin.woff2` (already a Latin subset) | license at commit `2111276` | 92,788 | `archivo-OFL.txt` |
| Martian Mono | `martian-mono.woff2` | [evilmartians/mono](https://github.com/evilmartians/mono); copied from `docs/fonts/martian-mono-latin.woff2` (already a Latin subset) | license at commit `8babba8` | 38,500 | `martian-mono-OFL.txt` |

Together: 314,208 bytes.

## How the four trimmed files were made

With fontTools 4.69.1 (`pip install fonttools==4.69.1 brotli`), a dev step only, in a scratch folder outside the repository:

```sh
U="U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+2000-206F,U+2074,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD"

pyftsubset "AtkinsonHyperlegibleNext[wght].ttf" --unicodes="$U" --layout-features='*' --flavor=woff2 --output-file=atkinson-hyperlegible-next.woff2
pyftsubset "Nunito[wght].ttf" --unicodes="$U" --layout-features='*' --flavor=woff2 --output-file=nunito.woff2
pyftsubset "JetBrainsMono[wght].ttf" --unicodes="$U" --layout-features='*' --flavor=woff2 --output-file=jetbrains-mono.woff2

# Fraunces: pin the soft setting first, keeping wght and opsz
fonttools varLib.instancer "Fraunces[SOFT,WONK,opsz,wght].ttf" SOFT=100 WONK=0 -o fraunces-soft.ttf
pyftsubset fraunces-soft.ttf --unicodes="$U" --layout-features='*' --flavor=woff2 --output-file=fraunces.woff2
```

Each `-OFL.txt` is that project's own `OFL.txt`: its first line is the copyright notice, followed by the full OFL 1.1 text.

## Weight ranges

From each file's `fvar` table, kept in `FONT_FILES` in `src/web-console/themes/names.mjs`: Atkinson Hyperlegible Next 200 to 800, Nunito 200 to 1000, Fraunces 100 to 900, JetBrains Mono 100 to 800, Archivo 100 to 900, Martian Mono 100 to 800.
