#!/usr/bin/env python3
"""Render a weekly engineering newsletter as both an Ops Console v2.3 web artifact
and an Outlook-safe inline-style email draft.

  render_newsletter.py --input issue.json --out-artifact issue.artifact.html \\
      --out-email issue.email.html [--ledger curated.json] [--brand ops-orange] \\
      [--artifact-url https://...] [--outlook-draft-url https://... | --shared] \\
      [--create-outlook-draft [--to a@b.com] [--cc c@d.com] [--tenant ...]] [--draft]

Exit 0 on success, 2 on invalid input or JSON, 1 when creating/opening the Outlook draft fails.
"""
from __future__ import annotations

import argparse
import datetime as dt
import html
import json
import math
import re
import subprocess
import sys
from pathlib import Path
from urllib.parse import urlparse

MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
HEX_RE = re.compile(r"^#[0-9A-Fa-f]{6}$")
ISO_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
INLINE_CODE_RE = re.compile(r"`([^`\n]+)`")

# Hand-tuned ops-orange and standard hue primaries from ops-console-design v2.3.
BRAND_PRESETS: dict[str, dict[str, dict[str, str]]] = {
    "ops-orange": {
        "light": {"signal": "#DA4800", "ink": "#A22B00", "on": "#111111"},
        "dark": {"signal": "#FF8642", "ink": "#FF9960", "on": "#111111"},
    },
    "red": {
        "light": {"signal": "#D92D20", "ink": "#C8140B", "on": "#FFFFFF"},
        "dark": {"signal": "#F66E5D", "ink": "#FB8371", "on": "#111111"},
    },
    "amber": {
        "light": {"signal": "#BD760A", "ink": "#8F5702", "on": "#111111"},
        "dark": {"signal": "#D78B2A", "ink": "#E4983A", "on": "#111111"},
    },
    "green": {
        "light": {"signal": "#199A52", "ink": "#05743A", "on": "#111111"},
        "dark": {"signal": "#44B86F", "ink": "#53C57B", "on": "#111111"},
    },
    "teal": {
        "light": {"signal": "#0E9488", "ink": "#0C7066", "on": "#111111"},
        "dark": {"signal": "#41B3A6", "ink": "#50C0B3", "on": "#111111"},
    },
    "cyan": {
        "light": {"signal": "#0891B2", "ink": "#056E88", "on": "#111111"},
        "dark": {"signal": "#3BAECF", "ink": "#4BBADD", "on": "#111111"},
    },
    "blue": {
        "light": {"signal": "#2563EB", "ink": "#1C59E0", "on": "#FFFFFF"},
        "dark": {"signal": "#6A9BFD", "ink": "#7FA9FD", "on": "#111111"},
    },
    "indigo": {
        "light": {"signal": "#4F46E5", "ink": "#4F46E5", "on": "#FFFFFF"},
        "dark": {"signal": "#8792FF", "ink": "#96A2FE", "on": "#111111"},
    },
    "violet": {
        "light": {"signal": "#7C3AED", "ink": "#7936E9", "on": "#FFFFFF"},
        "dark": {"signal": "#A486FD", "ink": "#AF98FE", "on": "#111111"},
    },
    "pink": {
        "light": {"signal": "#DB2777", "ink": "#C30265", "on": "#FFFFFF"},
        "dark": {"signal": "#F06A99", "ink": "#F67FA6", "on": "#111111"},
    },
    "graphite": {
        "light": {"signal": "#52525B", "ink": "#52525B", "on": "#FFFFFF"},
        "dark": {"signal": "#9D9DA7", "ink": "#AAAAB4", "on": "#111111"},
    },
}

DRAFT_SCRIPT = """on run argv
  set h to read POSIX file (item 1 of argv) as «class utf8»
  tell application "Microsoft Outlook"
    set m to make new outgoing message with properties {subject:(item 2 of argv), content:h}
    open m
  end tell
end run
"""


class NewsletterError(ValueError):
    """Raised when newsletter input, brand, or URLs fail validation."""


def _cbrt(x: float) -> float:
    return math.copysign(abs(x) ** (1.0 / 3.0), x)


def _js_round(x: float) -> int:
    # Match JS Math.round (half toward +inf) for exact parity with ops-console-design derive().
    return int(math.floor(x + 0.5))


def _hex2rgb(h: str) -> list[float]:
    raw = h.lstrip("#")
    return [int(raw[i : i + 2], 16) / 255.0 for i in (0, 2, 4)]


def _lin(c: float) -> float:
    return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4


def _gam(x: float) -> float:
    return 12.92 * x if x <= 0.0031308 else 1.055 * (x ** (1.0 / 2.4)) - 0.055


def _lum(h: str) -> float:
    r = [_lin(c) for c in _hex2rgb(h)]
    return 0.2126 * r[0] + 0.7152 * r[1] + 0.0722 * r[2]


def _contrast(a: str, b: str) -> float:
    x, y = _lum(a), _lum(b)
    return (max(x, y) + 0.05) / (min(x, y) + 0.05)


def _to_lch(hex_color: str) -> tuple[float, float, float]:
    r = [_lin(c) for c in _hex2rgb(hex_color)]
    l_val = _cbrt(0.4122214708 * r[0] + 0.5363325363 * r[1] + 0.0514459929 * r[2])
    m_val = _cbrt(0.2119034982 * r[0] + 0.6806995451 * r[1] + 0.1073969566 * r[2])
    s_val = _cbrt(0.0883024619 * r[0] + 0.2817188376 * r[1] + 0.6299787005 * r[2])
    L = 0.2104542553 * l_val + 0.793617785 * m_val - 0.0040720468 * s_val
    a = 1.9779984951 * l_val - 2.428592205 * m_val + 0.4505937099 * s_val
    b = 0.0259040371 * l_val + 0.7827717662 * m_val - 0.808675766 * s_val
    return L, math.hypot(a, b), math.atan2(b, a)


def _lch_rgb(L: float, C: float, h: float) -> list[float]:
    a = C * math.cos(h)
    b = C * math.sin(h)
    l_val = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3
    m_val = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3
    s_val = (L - 0.0894841775 * a - 1.291485548 * b) ** 3
    return [
        4.0767416621 * l_val - 3.3077115913 * m_val + 0.2309699292 * s_val,
        -1.2684380046 * l_val + 2.6097574011 * m_val - 0.3413193965 * s_val,
        -0.0041960863 * l_val - 0.7034186147 * m_val + 1.707614701 * s_val,
    ]


def _to_hex(L: float, C: float, h: float) -> str:
    while True:
        rgb = _lch_rgb(L, C, h)
        if C <= 0 or all(-0.0005 <= x <= 1.0005 for x in rgb):
            break
        C -= 0.004
    parts = [
        f"{_js_round(_gam(max(0.0, min(1.0, x))) * 255):02X}"
        for x in rgb
    ]
    return "#" + "".join(parts)


def derive_brand(hex_color: str) -> dict[str, dict[str, str]]:
    """Derive light and dark Ops Console brand tokens from a single #RRGGBB hex."""
    if not isinstance(hex_color, str) or not HEX_RE.fullmatch(hex_color.strip()):
        raise NewsletterError(f"brand: invalid hex color {hex_color!r} (expected #RRGGBB)")
    clean = hex_color.strip().upper()
    L, C, h = _to_lch(clean)
    light_bg, dark_bg = "#EAEAE7", "#151719"

    l_val = L
    while l_val > 0.2 and _contrast(_to_hex(l_val, C, h), light_bg) < 3.0:
        l_val -= 0.01
    sig_l = _to_hex(l_val, C, h)

    li_val = min(l_val, 0.55)
    while li_val > 0.15 and _contrast(_to_hex(li_val, C, h), light_bg) < 4.8:
        li_val -= 0.01
    ink_l = _to_hex(li_val, C, h)

    d_val = max(L, 0.7)
    cd_val = min(C, 0.17)
    while d_val < 0.92 and _contrast(_to_hex(d_val, cd_val, h), dark_bg) < 6.0:
        d_val += 0.01
    sig_d = _to_hex(d_val, cd_val, h)
    ink_d = _to_hex(min(0.93, d_val + 0.04), min(cd_val, 0.15), h)

    def on_color(bg_hex: str) -> str:
        return "#111111" if _contrast(bg_hex, "#111111") >= _contrast(bg_hex, "#FFFFFF") else "#FFFFFF"

    return {
        "light": {"signal": sig_l, "ink": ink_l, "on": on_color(sig_l)},
        "dark": {"signal": sig_d, "ink": ink_d, "on": on_color(sig_d)},
    }


def resolve_brand(brand: str) -> tuple[str, dict[str, dict[str, str]]]:
    """Resolve a preset brand name or #RRGGBB hex to (name, palette)."""
    if not isinstance(brand, str) or not brand.strip():
        raise NewsletterError("brand: must be a preset name or #RRGGBB hex")
    raw = brand.strip()
    key = raw.lower()
    if key in BRAND_PRESETS:
        preset = BRAND_PRESETS[key]
        return key, {"light": dict(preset["light"]), "dark": dict(preset["dark"])}
    if HEX_RE.fullmatch(raw):
        clean = raw.upper()
        return clean, derive_brand(clean)
    allowed = ", ".join(BRAND_PRESETS.keys())
    raise NewsletterError(f"brand: unknown brand {brand!r} (use #RRGGBB or one of: {allowed})")


def _esc(value: object) -> str:
    return html.escape(str(value), quote=True)


def _prose_html(text: str, code_style: str = "", code_class: str = "") -> str:
    """Escape prose and convert inline `backticks` safely after HTML escaping."""
    escaped = _esc(text)
    if code_style or code_class:
        cls_attr = f' class="{code_class}"' if code_class else ""
        style_attr = f' style="{code_style}"' if code_style else ""
        return INLINE_CODE_RE.sub(
            lambda m: f"<code{cls_attr}{style_attr}>{m.group(1)}</code>",
            escaped,
        )
    return INLINE_CODE_RE.sub(lambda m: f"<code>{m.group(1)}</code>", escaped)


def _safe_json_for_script(obj: object) -> str:
    """Serialize JSON safe to embed inside a <script type="application/json"> tag."""
    dumped = json.dumps(obj, ensure_ascii=False, indent=2)
    return (
        dumped.replace("&", "\\u0026")
        .replace("<", "\\u003c")
        .replace(">", "\\u003e")
        .replace("\u2028", "\\u2028")
        .replace("\u2029", "\\u2029")
    )


def _req_str(owner: dict, key: str, where: str) -> str:
    val = owner.get(key)
    if not isinstance(val, str) or not val.strip():
        raise NewsletterError(f"{where}: missing or empty '{key}'")
    return val.strip()


def _opt_str(owner: dict, key: str, where: str) -> str | None:
    val = owner.get(key)
    if val is None:
        return None
    if not isinstance(val, str):
        raise NewsletterError(f"{where}: '{key}' must be a string")
    stripped = val.strip()
    return stripped if stripped else None


def _opt_url(owner: dict, key: str, where: str) -> str | None:
    val = owner.get(key)
    if val is None:
        return None
    if not isinstance(val, str):
        raise NewsletterError(f"{where}: '{key}' must be a string URL")
    stripped = val.strip()
    if not stripped:
        return None
    if not stripped.startswith(("http://", "https://")):
        raise NewsletterError(f"{where}: '{key}' must start with http:// or https://")
    parsed = urlparse(stripped)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise NewsletterError(f"{where}: '{key}' is not a valid http(s) URL")
    return stripped


def _format_date(iso_date: str) -> str:
    parsed = dt.date.fromisoformat(iso_date)
    return f"{MONTHS[parsed.month - 1]} {parsed.day}, {parsed.year}"


def _validate_item(item: object, where: str, extra_keys: tuple[str, ...] = ()) -> dict:
    if not isinstance(item, dict):
        raise NewsletterError(f"{where}: must be an object")
    clean = {
        "title": _req_str(item, "title", where),
        "summary": _req_str(item, "summary", where),
        "action_label": _opt_str(item, "action_label", where),
        "action_url": _opt_url(item, "action_url", where),
    }
    for key in extra_keys:
        if key == "code":
            raw = item.get("code")
            if raw is None:
                clean["code"] = None
            elif isinstance(raw, str):
                clean["code"] = raw.strip("\n") if raw.strip() else None
            else:
                raise NewsletterError(f"{where}: 'code' must be a string")
        else:
            clean[key] = _opt_str(item, key, where)
    return clean


def _validate_data(data: object) -> tuple[dict, str, dict[str, dict[str, str]], dict[str, int]]:
    if not isinstance(data, dict):
        raise NewsletterError("input must be a JSON object")

    publication = _req_str(data, "publication", "newsletter")
    issue = _req_str(data, "issue", "newsletter")
    date_str = _req_str(data, "date", "newsletter")
    if not ISO_DATE_RE.fullmatch(date_str):
        raise NewsletterError(f"newsletter: 'date' must be YYYY-MM-DD, got {date_str!r}")
    try:
        dt.date.fromisoformat(date_str)
    except ValueError as exc:
        raise NewsletterError(f"newsletter: invalid calendar date {date_str!r}") from exc

    raw_brand = data.get("brand")
    if raw_brand is None or (isinstance(raw_brand, str) and not raw_brand.strip()):
        brand_input = "ops-orange"
    elif isinstance(raw_brand, str):
        brand_input = raw_brand
    else:
        raise NewsletterError("newsletter: 'brand' must be a string")
    brand_name, palette = resolve_brand(brand_input)

    preview = _opt_str(data, "preview", "newsletter")
    intro = _opt_str(data, "intro", "newsletter")
    artifact_url = _opt_url(data, "artifact_url", "newsletter")
    outlook_draft_url = _opt_url(data, "outlook_draft_url", "newsletter")
    feedback_url = _opt_url(data, "feedback_url", "newsletter")
    feedback_label = _opt_str(data, "feedback_label", "newsletter")

    raw_headline = data.get("headline")
    headline = None
    if raw_headline is not None:
        headline = _validate_item(raw_headline, "headline", ("tag", "why_it_matters", "proof"))

    def validate_list(field: str, extra: tuple[str, ...] = ()) -> list[dict]:
        raw = data.get(field)
        if raw is None:
            return []
        if not isinstance(raw, list):
            raise NewsletterError(f"newsletter: '{field}' must be a list")
        return [_validate_item(entry, f"{field}[{i}]", extra) for i, entry in enumerate(raw)]

    shipped = validate_list("shipped", ("tag", "proof"))
    tips = validate_list("tips", ("code", "code_label"))
    coming_soon = validate_list("coming_soon", ("eta",))

    counts = {
        "headline": 1 if headline else 0,
        "shipped": len(shipped),
        "tips": len(tips),
        "coming_soon": len(coming_soon),
    }
    if sum(counts.values()) == 0:
        raise NewsletterError("newsletter: must contain at least one item in headline, shipped, tips, or coming_soon")

    if not preview:
        if headline:
            preview = headline["title"]
        elif intro:
            preview = intro
        elif shipped:
            preview = shipped[0]["title"]
        elif tips:
            preview = tips[0]["title"]
        else:
            preview = coming_soon[0]["title"]

    normalized = {
        "publication": publication,
        "issue": issue,
        "date": date_str,
        "preview": preview,
        "intro": intro,
        "brand": brand_name,
        "artifact_url": artifact_url,
        "outlook_draft_url": outlook_draft_url,
        "feedback_url": feedback_url,
        "feedback_label": feedback_label,
        "headline": headline,
        "shipped": shipped,
        "tips": tips,
        "coming_soon": coming_soon,
    }
    return normalized, brand_name, palette, counts


def _render_plain_text(data: dict) -> str:
    """Render a plain-text fallback version of the newsletter for clipboard copy."""
    lines: list[str] = [
        f"{data['publication']} — {data['issue']} ({data['date']})",
        "",
    ]
    if data.get("artifact_url"):
        lines.append(f"Read full web edition: {data['artifact_url']}")
        lines.append("")
    if data.get("intro"):
        lines.append(data["intro"])
        lines.append("")

    if data["headline"]:
        hl = data["headline"]
        lines.append("## SPOTLIGHT")
        lines.append(hl["title"])
        lines.append(hl["summary"])
        if hl.get("why_it_matters"):
            lines.append(f"Why it matters: {hl['why_it_matters']}")
        if hl.get("proof"):
            lines.append(f"Proof: {hl['proof']}")
        if hl.get("action_url"):
            lines.append(f"{hl.get('action_label') or 'Try it'}: {hl['action_url']}")
        lines.append("")

    if data["shipped"]:
        lines.append("## SHIPPED")
        for item in data["shipped"]:
            prefix = f"[{item['tag']}] " if item.get("tag") else ""
            lines.append(f"- {prefix}{item['title']}: {item['summary']}")
            if item.get("proof"):
                lines.append(f"  Proof: {item['proof']}")
            if item.get("action_url"):
                lines.append(f"  {item.get('action_label') or 'Learn more'}: {item['action_url']}")
        lines.append("")

    if data["tips"]:
        lines.append("## TIPS & DEMOS")
        for item in data["tips"]:
            lines.append(f"- {item['title']}: {item['summary']}")
            if item.get("code"):
                lines.append(item["code"])
            if item.get("action_url"):
                lines.append(f"  {item.get('action_label') or 'Read docs'}: {item['action_url']}")
        lines.append("")

    if data["coming_soon"]:
        lines.append("## COMING SOON")
        for item in data["coming_soon"]:
            eta = f" (ETA {item['eta']})" if item.get("eta") else ""
            lines.append(f"- {item['title']}{eta}: {item['summary']}")
            if item.get("action_url"):
                lines.append(f"  {item.get('action_label') or 'Early access'}: {item['action_url']}")
        lines.append("")

    if data.get("feedback_url"):
        lines.append(f"{data.get('feedback_label') or 'Feedback & pitches'}: {data['feedback_url']}")

    return "\n".join(lines).strip() + "\n"


def _render_artifact(
    data: dict,
    palette: dict[str, dict[str, str]],
    counts: dict[str, int],
    outlook_email: dict[str, str],
) -> str:
    sig_l, ink_l, on_l = palette["light"]["signal"], palette["light"]["ink"], palette["light"]["on"]
    sig_d, ink_d, on_d = palette["dark"]["signal"], palette["dark"]["ink"], palette["dark"]["on"]

    pub = _esc(data["publication"])
    issue = _esc(data["issue"])
    date_iso = _esc(data["date"])
    date_human = _esc(_format_date(data["date"]))

    nav_links: list[str] = []
    if data["headline"]:
        nav_links.append('<a class="nav-pill" href="#spotlight">~/spotlight</a>')
    if data["shipped"]:
        nav_links.append('<a class="nav-pill" href="#shipped">~/shipped</a>')
    if data["tips"]:
        nav_links.append('<a class="nav-pill" href="#tips">~/tips</a>')
    if data["coming_soon"]:
        nav_links.append('<a class="nav-pill" href="#coming-soon">~/coming-soon</a>')

    stat_tiles = [
        ("Spotlight", counts["headline"], "featured release"),
        ("Shipped", counts["shipped"], "ready to use"),
        ("Tips & Demos", counts["tips"], "workflows & snippets"),
        ("Coming Soon", counts["coming_soon"], "early previews"),
    ]
    stats_html = "\n".join(
        f"""      <div class="stat-tile">
        <div class="label">{_esc(label)}</div>
        <div class="stat-val">{val}</div>
        <div class="stat-ctx">{_esc(ctx)}</div>
      </div>"""
        for label, val, ctx in stat_tiles
    )

    sections: list[str] = []

    if data["headline"]:
        hl = data["headline"]
        tag = _esc(hl["tag"] or "Featured")
        why_block = ""
        if hl.get("why_it_matters"):
            why_block = (
                '        <div class="callout">'
                '<span class="callout-tag">Why it matters //</span> '
                f'{_prose_html(hl["why_it_matters"])}'
                "</div>"
            )
        proof_pill = ""
        if hl.get("proof"):
            proof_pill = f'<span class="pill pill-ok">&#10003; {_esc(hl["proof"])}</span>'
        action_btn = ""
        if hl.get("action_url"):
            btn_label = _esc(hl.get("action_label") or "Try it")
            action_btn = (
                f'<a class="btn btn-primary" href="{_esc(hl["action_url"])}" '
                f'target="_blank" rel="noopener noreferrer">'
                f'<span class="btn-mark" aria-hidden="true">$ </span>{btn_label}</a>'
            )
        footer_row = ""
        if proof_pill or action_btn:
            footer_row = f'        <div class="card-actions">{proof_pill}{action_btn}</div>'

        sections.append(
            f"""    <section id="spotlight" class="section" aria-labelledby="h-spotlight">
      <h2 id="h-spotlight" class="sec-head"><span class="mark" aria-hidden="true">## </span>Spotlight</h2>
      <article class="panel panel-spotlight">
        <div class="strip">
          <span>Spotlight <span class="strip-sep">//</span> <span class="strip-note">{tag}</span></span>
          <span class="strip-meta">Issue {issue}</span>
        </div>
        <div class="panel-body">
          <h3 class="spot-title">{_esc(hl["title"])}</h3>
          <p class="prose">{_prose_html(hl["summary"])}</p>
{why_block}
{footer_row}
        </div>
      </article>
    </section>"""
        )

    if data["shipped"]:
        cards: list[str] = []
        for item in data["shipped"]:
            tag_html = f'<span class="tag-pill">{_esc(item["tag"])}</span>' if item.get("tag") else ""
            proof_html = (
                f'<span class="pill pill-ok">&#10003; {_esc(item["proof"])}</span>'
                if item.get("proof")
                else ""
            )
            link_html = ""
            if item.get("action_url"):
                lbl = _esc(item.get("action_label") or "Learn more")
                link_html = (
                    f'<a class="inline-cta" href="{_esc(item["action_url"])}" '
                    f'target="_blank" rel="noopener noreferrer">{lbl} &rarr;</a>'
                )
            meta_row = f'<div class="card-meta">{tag_html}{proof_html}</div>' if (tag_html or proof_html) else ""
            cta_row = f'<div class="card-cta">{link_html}</div>' if link_html else ""
            cards.append(
                f"""        <article class="panel card">
          <div class="panel-body">
            {meta_row}
            <h3 class="card-title">{_esc(item["title"])}</h3>
            <p class="prose">{_prose_html(item["summary"])}</p>
            {cta_row}
          </div>
        </article>"""
            )
        sections.append(
            f"""    <section id="shipped" class="section" aria-labelledby="h-shipped">
      <h2 id="h-shipped" class="sec-head"><span class="mark" aria-hidden="true">## </span>Shipped</h2>
      <div class="card-grid">
{chr(10).join(cards)}
      </div>
    </section>"""
        )

    if data["tips"]:
        tip_cards: list[str] = []
        for idx, item in enumerate(data["tips"], start=1):
            code_block = ""
            if item.get("code"):
                code_lbl = _esc(item.get("code_label") or "Command")
                code_id = f"tip-code-{idx}"
                code_block = f"""          <div class="code-panel">
            <div class="code-strip">
              <span>Snippet <span class="strip-sep">//</span> <span class="strip-note">{code_lbl}</span></span>
              <button type="button" class="copy-btn" data-copy-target="{code_id}" aria-label="Copy command">Copy</button>
            </div>
            <pre class="code-body"><code id="{code_id}">{_esc(item["code"])}</code></pre>
          </div>"""
            link_html = ""
            if item.get("action_url"):
                lbl = _esc(item.get("action_label") or "Read docs")
                link_html = (
                    f'<div class="card-cta"><a class="inline-cta" href="{_esc(item["action_url"])}" '
                    f'target="_blank" rel="noopener noreferrer">{lbl} &rarr;</a></div>'
                )
            tip_cards.append(
                f"""        <article class="panel card">
          <div class="panel-body">
            <h3 class="card-title">{_esc(item["title"])}</h3>
            <p class="prose">{_prose_html(item["summary"])}</p>
{code_block}
            {link_html}
          </div>
        </article>"""
            )
        sections.append(
            f"""    <section id="tips" class="section" aria-labelledby="h-tips">
      <h2 id="h-tips" class="sec-head"><span class="mark" aria-hidden="true">## </span>Tips &amp; Demos</h2>
      <div class="stack-list">
{chr(10).join(tip_cards)}
      </div>
    </section>"""
        )

    if data["coming_soon"]:
        soon_cards: list[str] = []
        for item in data["coming_soon"]:
            eta_html = (
                f'<span class="pill pill-open">&#9675; ETA {_esc(item["eta"])}</span>'
                if item.get("eta")
                else '<span class="pill pill-open">&#9675; Preview</span>'
            )
            link_html = ""
            if item.get("action_url"):
                lbl = _esc(item.get("action_label") or "Early access")
                link_html = (
                    f'<div class="card-cta"><a class="inline-cta" href="{_esc(item["action_url"])}" '
                    f'target="_blank" rel="noopener noreferrer">{lbl} &rarr;</a></div>'
                )
            soon_cards.append(
                f"""        <article class="panel card card-soon">
          <div class="panel-body">
            <div class="card-meta">{eta_html}</div>
            <h3 class="card-title">{_esc(item["title"])}</h3>
            <p class="prose">{_prose_html(item["summary"])}</p>
            {link_html}
          </div>
        </article>"""
            )
        sections.append(
            f"""    <section id="coming-soon" class="section" aria-labelledby="h-soon">
      <h2 id="h-soon" class="sec-head"><span class="mark" aria-hidden="true">## </span>Coming Soon</h2>
      <div class="card-grid">
{chr(10).join(soon_cards)}
      </div>
    </section>"""
        )

    intro_html = f'      <p class="lead">{_prose_html(data["intro"])}</p>' if data.get("intro") else ""

    feedback_html = ""
    if data.get("feedback_url"):
        fb_label = _esc(data.get("feedback_label") or "Send feedback or pitch next week's issue")
        feedback_html = (
            f'<a class="inline-cta" href="{_esc(data["feedback_url"])}" '
            f'target="_blank" rel="noopener noreferrer">{fb_label} &rarr;</a>'
        )

    if data.get("outlook_draft_url"):
        outlook_btn_html = (
            f'<a class="btn btn-outlook" href="{_esc(data["outlook_draft_url"])}" '
            'target="_blank" rel="noopener noreferrer" data-outlook-mode="direct">Open in Outlook</a>'
        )
        outlook_toast_html = ""
        outlook_js = ""
    else:
        outlook_btn_html = (
            '<button class="btn btn-outlook" type="button" data-open-outlook '
            'data-outlook-mode="clipboard">Copy for Outlook</button>'
        )
        outlook_toast_html = '\n<div id="outlook-toast" class="toast" aria-hidden="true"></div>'
        outlook_js = r"""
  var toastEl=document.getElementById("outlook-toast");
  var toastTimer=null;
  function showToast(ok,tag,msg,actionUrl,actionLabel){
    if(toastTimer) clearTimeout(toastTimer);
    if(toastEl){
      toastEl.textContent="";
      var span=document.createElement("span");
      span.className="toast-tag";
      span.textContent=tag;
      toastEl.appendChild(span);
      toastEl.appendChild(document.createTextNode(" "+msg));
      if(actionUrl&&actionLabel){
        var link=document.createElement("a");
        link.className="toast-link";
        link.href=actionUrl;
        link.target="_blank";
        link.rel="noopener noreferrer";
        link.textContent=actionLabel;
        toastEl.appendChild(link);
      }
      toastEl.classList.toggle("toast-warn",!ok);
      toastEl.classList.add("is-visible");
      toastEl.setAttribute("aria-hidden","false");
      toastTimer=setTimeout(function(){
        toastEl.classList.remove("is-visible");
        toastEl.setAttribute("aria-hidden","true");
        toastTimer=null;
      },actionUrl?8000:4500);
    }
    announce(msg);
  }
  var isSandboxed=(window.origin==="null");
  function legacyCopyHtml(htmlStr,plainStr,returnFocus){
    var div=document.createElement("div");
    div.style.position="fixed"; div.style.top="-9999px"; div.style.left="-9999px";
    div.style.opacity="0"; div.style.pointerEvents="none";
    div.textContent=plainStr||" ";
    document.body.appendChild(div);
    var handled=false;
    function onCopy(ev){
      if(ev.clipboardData){
        ev.clipboardData.setData("text/html",htmlStr);
        ev.clipboardData.setData("text/plain",plainStr||"");
        ev.preventDefault();
        handled=true;
      }
    }
    var ok=false;
    document.addEventListener("copy",onCopy,true);
    try{
      var range=document.createRange();
      range.selectNodeContents(div);
      var sel=window.getSelection();
      if(sel){sel.removeAllRanges(); sel.addRange(range);}
      ok=document.execCommand("copy");
      if(sel) sel.removeAllRanges();
    }catch(e){ok=false;}
    finally{
      document.removeEventListener("copy",onCopy,true);
      document.body.removeChild(div);
      if(returnFocus&&returnFocus.focus) returnFocus.focus();
    }
    return Boolean(ok&&handled);
  }
  function copyRichHtml(htmlStr,plainStr,returnFocus,onDone){
    if(isSandboxed){
      onDone(legacyCopyHtml(htmlStr,plainStr,returnFocus));
      return;
    }
    if(navigator.clipboard&&navigator.clipboard.write&&typeof ClipboardItem!=="undefined"){
      try{
        var item=new ClipboardItem({
          "text/html":new Blob([htmlStr],{type:"text/html"}),
          "text/plain":new Blob([plainStr||""],{type:"text/plain"})
        });
        navigator.clipboard.write([item]).then(function(){onDone(true);}).catch(function(){onDone(legacyCopyHtml(htmlStr,plainStr,returnFocus));});
        return;
      }catch(e){}
    }
    onDone(legacyCopyHtml(htmlStr,plainStr,returnFocus));
  }
  var outlookPayload=null;
  var dataNode=document.getElementById("newsletter-data");
  if(dataNode){
    try{
      var parsed=JSON.parse(dataNode.textContent||"{}");
      if(parsed&&parsed.outlook_email) outlookPayload=parsed.outlook_email;
    }catch(e){outlookPayload=null;}
  }
  var outlookSeq=0;
  [].slice.call(document.querySelectorAll("[data-open-outlook]")).forEach(function(btn){
    btn.addEventListener("click",function(){
      if(!outlookPayload||!outlookPayload.html){
        showToast(false,"\u25B2 WARN //","Email payload unavailable");
        return;
      }
      var seq=++outlookSeq;
      var subject=outlookPayload.subject||document.title||"";
      var composeUrl="https://outlook.cloud.microsoft/mail/deeplink/compose?subject="+encodeURIComponent(subject);
      function finish(ok){
        if(seq!==outlookSeq) return;
        if(isSandboxed){
          if(ok){
            showToast(true,"\u2713 OK //","Email HTML copied \u2014 switch to Outlook and press Cmd/Ctrl+V");
          }else{
            showToast(false,"\u25B2 WARN //","Could not copy email HTML \u2014 open .email.html to paste");
          }
          return;
        }
        window.open(composeUrl,"_blank","noopener,noreferrer");
        if(ok){
          showToast(true,"\u2713 OK //","Email HTML copied \u2014 press Cmd/Ctrl+V in Outlook",composeUrl,"Open Outlook \u2192");
        }else{
          showToast(false,"\u25B2 WARN //","Could not copy email HTML \u2014 open .email.html to paste",composeUrl,"Open Outlook \u2192");
        }
      }
      copyRichHtml(outlookPayload.html,outlookPayload.plain||"",btn,finish);
    });
  });"""

    embedded_payload = dict(data)
    embedded_payload["counts"] = counts
    embedded_payload["outlook_email"] = outlook_email
    embedded_json = _safe_json_for_script(embedded_payload)

    return f"""<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" media="(prefers-color-scheme: light)" content="#EAEAE7">
<meta name="theme-color" media="(prefers-color-scheme: dark)" content="#0D0E0F">
<title>{pub} — {issue}</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600&family=JetBrains+Mono:wght@400;500&display=swap" rel="stylesheet">
<style>
:root {{
  --mono: "JetBrains Mono", ui-monospace, Menlo, Consolas, monospace;
  --sans: "Inter", system-ui, -apple-system, "Segoe UI", sans-serif;
  --sig-l: {sig_l}; --ink-l: {ink_l}; --on-l: {on_l};
  --sig-d: {sig_d}; --ink-d: {ink_d}; --on-d: {on_d};
  --bg: light-dark(#EAEAE7, #0D0E0F);
  --dot: light-dark(#C9C9C5, #25272A);
  --surface: light-dark(#F5F5F2, #151719);
  --sunken: light-dark(#E0E0DC, #090A0B);
  --fg: light-dark(#141414, #E3E5E8);
  --muted: light-dark(#575757, #8D939B);
  --line: light-dark(#141414, #454A52);
  --soft: light-dark(#C4C4BF, #2A2D32);
  --signal: light-dark(var(--sig-l), var(--sig-d));
  --signal-ink: light-dark(var(--ink-l), var(--ink-d));
  --on-signal: light-dark(var(--on-l), var(--on-d));
  --strip-signal: light-dark(var(--sig-d), var(--sig-l));
  --info: light-dark(#4A5568, #9AA4B2);
  --ok: light-dark(#1A7F37, #3FB950);
  --warn: light-dark(#8A5A00, #D29922);
  --crit: light-dark(#C62531, #F85149);
  --t-instant: 80ms; --t-fast: 150ms; --t-base: 220ms; --t-slow: 360ms; --t-data: 600ms;
  --e-out: cubic-bezier(.2, .8, .2, 1);
  --e-in: cubic-bezier(.4, 0, 1, 1);
  --e-move: cubic-bezier(.6, 0, .2, 1);
  color-scheme: light;
}}
@media (prefers-color-scheme: dark) {{ :root:not([data-theme="light"]) {{ color-scheme: dark; }} }}
:root[data-theme="dark"] {{ color-scheme: dark; }}
:root[data-mode="light"] {{ color-scheme: light; }}
:root[data-mode="dark"] {{ color-scheme: dark; }}

*, *::before, *::after {{ box-sizing: border-box; }}
html {{ scroll-behavior: smooth; }}
body {{
  margin: 0;
  background-color: var(--bg);
  background-image: radial-gradient(var(--dot) 1px, transparent 1.6px);
  background-size: 22px 22px;
  color: var(--fg);
  font: 400 .86rem/1.65 var(--mono);
  -webkit-font-smoothing: antialiased;
}}

a {{ color: var(--signal-ink); text-decoration: underline; text-underline-offset: 3px; }}
a, button {{ touch-action: manipulation; }}
h1, h2, h3 {{ text-wrap: balance; }}
a:focus-visible, button:focus-visible {{ outline: 2px solid var(--signal); outline-offset: 2px; }}
.sr-only {{
  position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px;
  overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0;
}}

.skip-link {{
  position: absolute; left: -9999px; top: 8px; z-index: 100;
  padding: 8px 14px; border-radius: 999px; background: var(--fg); color: var(--bg);
  font: 500 .75rem/1 var(--mono); text-decoration: none;
}}
.skip-link:focus {{ left: 16px; }}

.topbar {{
  position: sticky; top: 0; z-index: 40;
  background: var(--surface); border-bottom: 1px solid var(--line);
}}
.topbar-inner {{
  max-width: 1040px; margin: 0 auto; padding: 10px 20px;
  display: flex; align-items: center; justify-content: space-between; gap: 16px;
}}
.topbar-brand {{
  display: flex; align-items: center; gap: 10px; min-width: 0;
  font: 500 .75rem/1.2 var(--mono); letter-spacing: .08em; text-transform: uppercase;
}}
.topbar-title {{
  min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}}
.led {{
  width: 8px; height: 8px; border-radius: 999px; background: var(--signal); flex: none;
}}
.topbar-meta {{ color: var(--muted); white-space: nowrap; }}
.topbar-nav {{ display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }}
.nav-pill {{
  display: inline-flex; align-items: center; min-height: 28px; padding: 5px 10px; border-radius: 999px;
  border: 1px solid transparent; color: var(--muted); text-decoration: none;
  font: 500 .7rem/1 var(--mono); letter-spacing: .06em; text-transform: uppercase;
  transition: color var(--t-instant) var(--e-out), border-color var(--t-instant) var(--e-out);
}}
.nav-pill:hover {{ color: var(--fg); border-color: var(--line); }}
.topbar-right {{ display: flex; align-items: center; gap: 12px; flex: none; }}

.page {{ max-width: 1040px; margin: 0 auto; padding: 28px 20px 56px; }}

.panel {{
  background: var(--surface); border: 1px dashed var(--line); border-radius: 3px;
  animation: rise var(--t-base) var(--e-out) both;
}}
.panel-body {{ padding: 20px; }}
.hero {{ margin-bottom: 28px; }}
.eyebrow {{
  display: flex; align-items: center; gap: 8px; margin-bottom: 12px;
  font: 500 .7rem/1.2 var(--mono); letter-spacing: .1em; text-transform: uppercase; color: var(--muted);
}}
.display-title {{
  margin: 0 0 12px; font: 500 clamp(1.6rem, 3.4vw, 2.4rem)/1.12 var(--mono);
  letter-spacing: -.03em; color: var(--fg);
}}
.mark {{ color: var(--signal); }}
.cursor {{
  display: inline-block; color: var(--signal); margin-left: 4px;
  animation: blink 1s steps(1) infinite;
}}
.lead {{
  margin: 0 0 20px; max-width: 68ch;
  font: 400 1.05rem/1.68 var(--sans); color: var(--muted);
}}

.stats-row {{
  display: grid; grid-template-columns: repeat(auto-fit, minmax(165px, 1fr));
  gap: 12px; padding-top: 18px; border-top: 1px dashed var(--soft);
}}
.stat-tile {{
  padding: 12px 14px; background: var(--bg); border: 1px dashed var(--soft); border-radius: 3px;
}}
.label {{
  font: 500 .7rem/1.2 var(--mono); letter-spacing: .1em; text-transform: uppercase; color: var(--muted);
}}
.stat-val {{
  margin: 4px 0 2px; font: 500 1.85rem/1.1 var(--mono); letter-spacing: -.03em;
  font-variant-numeric: tabular-nums; color: var(--fg);
}}
.stat-ctx {{ font: 400 .75rem/1.3 var(--mono); color: var(--muted); }}

.section {{ margin-top: 32px; scroll-margin-top: 72px; }}
.sec-head {{
  margin: 0 0 14px; font: 500 1rem/1.3 var(--mono);
  letter-spacing: .08em; text-transform: uppercase; color: var(--fg);
}}

.strip {{
  display: flex; align-items: center; justify-content: space-between; gap: 12px;
  padding: 8px 18px; background: var(--fg); color: var(--bg);
  font: 500 .7rem/1.2 var(--mono); letter-spacing: .1em; text-transform: uppercase;
  border-radius: 2px 2px 0 0;
  animation: wipe 180ms var(--e-out) both;
}}
.strip-sep {{ opacity: .55; }}
.strip-note {{ color: var(--strip-signal); }}
.strip-meta {{ opacity: .75; }}

.spot-title {{
  margin: 0 0 10px; font: 500 1.3rem/1.3 var(--mono); letter-spacing: -.02em; color: var(--fg);
  overflow-wrap: break-word;
}}
.card-title {{
  margin: 0 0 8px; font: 500 1.02rem/1.35 var(--mono); letter-spacing: -.01em; color: var(--fg);
  overflow-wrap: break-word;
}}
.prose {{
  margin: 0; max-width: 68ch; font: 400 1rem/1.7 var(--sans); color: var(--fg);
  overflow-wrap: break-word;
}}
.prose code {{
  padding: 1px 5px; border-radius: 3px; background: var(--sunken);
  font: 400 .84rem/1.4 var(--mono);
}}

.callout {{
  margin-top: 16px; padding: 12px 14px;
  border-left: 3px solid var(--signal); border-radius: 0 3px 3px 0;
  background: color-mix(in srgb, var(--signal) 10%, var(--surface));
  font: 400 .9rem/1.6 var(--sans); color: var(--fg);
}}
.callout-tag {{
  font: 500 .72rem/1 var(--mono); letter-spacing: .08em; text-transform: uppercase;
  color: var(--signal-ink); margin-right: 4px;
}}

.card-meta {{ display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-bottom: 10px; }}
.card-actions {{
  display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
  gap: 12px; margin-top: 18px; padding-top: 14px; border-top: 1px dashed var(--soft);
}}
.card-cta {{ margin-top: 14px; }}

.tag-pill {{
  display: inline-flex; align-items: center; padding: 3px 9px; border-radius: 999px;
  border: 1px solid var(--soft); background: var(--bg); color: var(--muted);
  font: 500 .7rem/1.1 var(--mono); letter-spacing: .08em; text-transform: uppercase;
}}
.pill {{
  display: inline-flex; align-items: center; gap: 4px; padding: 4px 10px; border-radius: 999px;
  font: 500 .7rem/1.2 var(--mono); letter-spacing: .06em; text-transform: uppercase;
}}
.pill-ok {{
  color: var(--ok); border: 1px solid var(--ok);
  background: color-mix(in srgb, var(--ok) 10%, var(--surface));
}}
.pill-open {{
  color: var(--muted); border: 1px dashed var(--line); background: var(--bg);
}}

.btn {{
  display: inline-flex; align-items: center; gap: 2px; min-height: 36px; padding: 8px 16px;
  border-radius: 999px; text-decoration: none;
  font: 500 .72rem/1 var(--mono); letter-spacing: .08em; text-transform: uppercase;
  transition: transform var(--t-instant) var(--e-out), background-color var(--t-instant) var(--e-out), border-color var(--t-instant) var(--e-out), color var(--t-instant) var(--e-out);
}}
.btn:active {{ transform: translateY(1px); }}
.btn-primary {{ background: var(--fg); color: var(--bg); border: 1px solid var(--fg); }}
.btn-primary:hover {{ background: var(--signal); color: var(--on-signal); border-color: var(--signal); }}
.btn-primary:hover .btn-mark {{ color: var(--on-signal); }}
.btn-mark {{ color: var(--strip-signal); }}
.btn-outlook {{
  background: var(--surface); color: var(--fg); border: 1px solid var(--line);
  cursor: pointer; white-space: nowrap; min-height: 36px; padding: 7px 14px;
  font: 500 .7rem/1 var(--mono); letter-spacing: .08em; text-transform: uppercase;
}}
.btn-outlook:hover {{ border-color: var(--signal); color: var(--signal-ink); background: var(--bg); }}

.toast {{
  position: fixed;
  right: max(20px, env(safe-area-inset-right, 0px));
  bottom: max(20px, env(safe-area-inset-bottom, 0px));
  z-index: 60;
  max-width: min(460px, calc(100vw - 32px));
  padding: 10px 14px; border-radius: 3px;
  background: var(--surface); color: var(--fg);
  border: 1px solid var(--ok);
  box-shadow: 0 0 0 3px var(--bg);
  font: 500 .74rem/1.45 var(--mono);
  opacity: 0; pointer-events: none; transform: translateY(12px);
  transition: opacity var(--t-fast) var(--e-in), transform var(--t-fast) var(--e-in);
}}
.toast.is-visible {{
  opacity: 1; pointer-events: auto; transform: translateY(0);
  transition: opacity var(--t-base) var(--e-out), transform var(--t-base) var(--e-out);
}}
.toast.toast-warn {{ border-color: var(--warn); }}
.toast-tag {{ color: var(--ok); letter-spacing: .06em; text-transform: uppercase; margin-right: 4px; }}
.toast.toast-warn .toast-tag {{ color: var(--warn); }}
.toast-link {{
  display: inline-block; margin-left: 8px;
  color: var(--signal-ink); text-decoration: underline; text-underline-offset: 3px;
  white-space: nowrap;
}}
.toast-link:hover {{ color: var(--fg); }}

.inline-cta {{
  font: 500 .78rem/1.4 var(--mono); color: var(--signal-ink); text-decoration: underline;
  text-underline-offset: 3px;
  transition: color var(--t-instant) var(--e-out);
}}
.inline-cta:hover {{ color: var(--fg); text-decoration-thickness: 2px; }}

.card-grid {{
  display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px;
}}
.stack-list {{ display: flex; flex-direction: column; gap: 16px; }}
.card-soon {{ background: var(--bg); }}

.code-panel {{
  margin-top: 14px; border: 1px dashed var(--soft); border-radius: 3px; overflow: hidden;
}}
.code-strip {{
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
  padding: 6px 12px; background: var(--fg); color: var(--bg);
  font: 500 .7rem/1.2 var(--mono); letter-spacing: .08em; text-transform: uppercase;
}}
.copy-btn {{
  display: inline-flex; align-items: center; min-height: 28px;
  padding: 4px 10px; border-radius: 999px; border: 1px solid var(--bg);
  background: transparent; color: var(--bg); cursor: pointer;
  font: 500 .7rem/1 var(--mono); letter-spacing: .08em; text-transform: uppercase;
  transition: background-color var(--t-instant) var(--e-out), color var(--t-instant) var(--e-out), border-color var(--t-instant) var(--e-out);
}}
.copy-btn:hover {{ background: var(--bg); color: var(--fg); border-color: var(--bg); }}
.code-strip .copy-btn:focus-visible {{ outline: 2px solid var(--strip-signal); outline-offset: 2px; }}
.code-body {{
  margin: 0; padding: 14px; overflow-x: auto; background: var(--sunken); color: var(--fg);
  font: 400 .8rem/1.6 var(--mono);
}}

.footer {{
  margin-top: 40px; padding-top: 18px; border-top: 1px dashed var(--line);
  display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px;
  font: 400 .78rem/1.5 var(--mono); color: var(--muted);
}}

@keyframes rise {{ from {{ opacity: 0; transform: translateY(6px); }} }}
@keyframes wipe {{ from {{ clip-path: inset(0 100% 0 0); }} to {{ clip-path: inset(0 0 0 0); }} }}
@keyframes blink {{ 50% {{ opacity: 0; }} }}

.theme-btn {{
  display: grid; place-items: center; width: 36px; height: 36px; padding: 0;
  border-radius: 999px; border: 1px solid var(--line); background: var(--surface);
  color: var(--fg); cursor: pointer; flex: none;
  transition: transform 80ms cubic-bezier(.2, .8, .2, 1), border-color var(--t-instant) var(--e-out), color var(--t-instant) var(--e-out), background-color var(--t-instant) var(--e-out);
}}
.theme-btn:hover {{ border-color: var(--signal); color: var(--signal-ink); background: var(--bg); }}
.theme-btn:active {{ transform: translateY(1px) scale(.96); }}
@media (pointer: coarse) {{
  .theme-btn {{ width: 44px; height: 44px; }}
  .copy-btn, .btn, .nav-pill {{ min-height: 44px; }}
}}
.theme-btn svg {{
  width: 20px; height: 20px; fill: none; stroke: currentColor;
  stroke-width: 1.5; stroke-linecap: round; stroke-linejoin: round; overflow: visible;
}}
.theme-btn .core, .theme-btn .rays line {{
  transform-box: view-box; transform-origin: 12px 12px;
  transition: transform 220ms cubic-bezier(.6, 0, .2, 1), opacity 150ms;
}}
.theme-btn .rays line {{ transition-delay: calc(var(--i) * 18ms + 120ms); }}
.theme-btn .core {{ transition-delay: 120ms; }}
.theme-btn .moon {{
  stroke-dasharray: 1; stroke-dashoffset: 1;
  transition: stroke-dashoffset 220ms cubic-bezier(.4, 0, 1, 1);
}}
.theme-btn[aria-pressed="true"] .core {{ transform: scale(.4); opacity: 0; transition-delay: 0ms; }}
.theme-btn[aria-pressed="true"] .rays line {{ transform: scale(.45); opacity: 0; transition-delay: calc(var(--i) * 18ms); }}
.theme-btn[aria-pressed="true"] .moon {{
  stroke-dashoffset: 0; transition: stroke-dashoffset 360ms cubic-bezier(.6, 0, .2, 1) 140ms;
}}
::view-transition-old(root), ::view-transition-new(root) {{ animation: none; mix-blend-mode: normal; }}
::view-transition-new(root) {{ animation: theme-reveal 360ms cubic-bezier(.6, 0, .2, 1); }}
@keyframes theme-reveal {{
  from {{ clip-path: circle(0 at var(--vx, 100%) var(--vy, 0)); }}
  to {{ clip-path: circle(150vmax at var(--vx, 100%) var(--vy, 0)); }}
}}

@media (max-width: 760px) {{
  .card-grid {{ grid-template-columns: 1fr; }}
  .topbar-nav {{ display: none; }}
}}

@media (max-width: 480px) {{
  .topbar-inner {{ padding: 10px 12px; gap: 8px; }}
  .topbar-meta {{ display: none; }}
  .topbar-right {{ gap: 8px; }}
  .btn-outlook {{ padding: 6px 10px; font-size: .66rem; letter-spacing: .04em; }}
}}

@media (prefers-reduced-motion: reduce) {{
  html {{ scroll-behavior: auto; }}
  .panel, .strip, .cursor {{ animation: none !important; }}
  .theme-btn, .theme-btn *, .btn, .copy-btn, .inline-cta, .nav-pill {{ transition: none !important; }}
  .toast {{ transform: none; transition: opacity 100ms linear !important; }}
  ::view-transition-new(root) {{ animation: none; }}
}}

@media (prefers-contrast: more) {{
  :root {{ --muted: var(--fg); --soft: var(--line); }}
  body {{ background-image: none; }}
  .panel, .stat-tile, .code-panel, .pill-open, .footer, .stats-row, .card-actions {{ border-style: solid; }}
}}

@media print {{
  :root, :root[data-mode="dark"], :root[data-theme="dark"] {{
    color-scheme: light !important;
    --bg: #FFFFFF; --surface: #FFFFFF; --sunken: #F0F0ED;
    --fg: #141414; --muted: #575757; --line: #141414; --soft: #C4C4BF;
  }}
  body {{ background: #FFFFFF; background-image: none; color: #141414; }}
  .topbar, .theme-btn, .copy-btn, .skip-link, .btn-outlook, .toast {{ display: none !important; }}
  .page {{ max-width: 100%; padding: 0; }}
  .panel {{ break-inside: avoid; animation: none; }}
  .cursor {{ animation: none; }}
  a[href^="http"]::after {{ content: " (" attr(href) ")"; font-size: .72rem; color: #575757; }}
}}
</style>
</head>
<body>
<a class="skip-link" href="#main">Skip to content</a>
<header class="topbar">
  <div class="topbar-inner">
    <div class="topbar-brand">
      <span class="led" aria-hidden="true"></span>
      <span class="topbar-title">{pub}</span>
      <span class="topbar-meta">// {issue}</span>
    </div>
    <nav class="topbar-nav" aria-label="Sections">
      {"".join(nav_links)}
    </nav>
    <div class="topbar-right">
      {outlook_btn_html}
      <button class="theme-btn" type="button" data-theme-toggle aria-pressed="false" aria-label="Switch to dark theme"><svg viewBox="0 0 24 24" aria-hidden="true"><circle class="core" cx="12" cy="12" r="4"/><g class="rays"><line style="--i:0" x1="12" y1="2" x2="12" y2="4"/><line style="--i:1" x1="17.66" y1="6.34" x2="19.07" y2="4.93"/><line style="--i:2" x1="20" y1="12" x2="22" y2="12"/><line style="--i:3" x1="17.66" y1="17.66" x2="19.07" y2="19.07"/><line style="--i:4" x1="12" y1="20" x2="12" y2="22"/><line style="--i:5" x1="4.93" y1="19.07" x2="6.34" y2="17.66"/><line style="--i:6" x1="2" y1="12" x2="4" y2="12"/><line style="--i:7" x1="4.93" y1="4.93" x2="6.34" y2="6.34"/></g><path class="moon" pathLength="1" d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg></button>
    </div>
  </div>
</header>

<main id="main" class="page">
  <section class="panel hero">
    <div class="panel-body">
      <div class="eyebrow"><span class="led" aria-hidden="true"></span><span>Issue {issue} // {date_human} ({date_iso})</span></div>
      <h1 class="display-title"><span class="mark" aria-hidden="true">&gt; </span>{pub}<span class="cursor" aria-hidden="true">&#9608;</span></h1>
{intro_html}
      <div class="stats-row" aria-label="Issue counts">
{stats_html}
      </div>
    </div>
  </section>

{chr(10).join(sections)}

  <footer class="footer">
    <span>{pub} // {issue} &middot; {date_iso}</span>
    <span>{feedback_html}</span>
  </footer>
</main>
<div id="copy-status" class="sr-only" role="status" aria-live="polite" aria-atomic="true"></div>{outlook_toast_html}

<script id="newsletter-data" type="application/json">
{embedded_json}
</script>
<script>
(function(){{
  var root=document.documentElement, KEY="ops-theme", mq=window.matchMedia("(prefers-color-scheme: dark)");
  var btns=[].slice.call(document.querySelectorAll("[data-theme-toggle]"));
  function sys(){{var t=root.getAttribute("data-theme"); return t?t==="dark":mq.matches;}}
  function isDark(){{var m=root.getAttribute("data-mode"); return m?m==="dark":sys();}}
  function paint(){{var d=isDark(); btns.forEach(function(b){{b.setAttribute("aria-pressed",String(d)); b.setAttribute("aria-label",d?"Switch to light theme":"Switch to dark theme"); b.title=b.getAttribute("aria-label");}});}}
  function set(dark){{
    if(dark===sys()){{root.removeAttribute("data-mode"); try{{localStorage.removeItem(KEY);}}catch(e){{}}}}
    else{{root.setAttribute("data-mode",dark?"dark":"light"); try{{localStorage.setItem(KEY,dark?"dark":"light");}}catch(e){{}}}}
    paint();
  }}
  try{{var saved=localStorage.getItem(KEY); if(saved==="dark"||saved==="light") root.setAttribute("data-mode",saved);}}catch(e){{}}
  paint();
  btns.forEach(function(b){{b.addEventListener("click",function(){{
    var next=!isDark(), r=b.getBoundingClientRect();
    var still=root.getAttribute("data-motion")==="off"||window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if(!document.startViewTransition||still){{set(next); return;}}
    root.style.setProperty("--vx",(r.left+r.width/2)+"px"); root.style.setProperty("--vy",(r.top+r.height/2)+"px");
    document.startViewTransition(function(){{set(next);}});
  }});}});
  if(mq.addEventListener) mq.addEventListener("change",paint);
  new MutationObserver(paint).observe(root,{{attributes:true,attributeFilter:["data-theme","data-mode"]}});

  var copyStatus=document.getElementById("copy-status");
  function announce(msg){{
    if(!copyStatus) return;
    copyStatus.textContent="";
    setTimeout(function(){{copyStatus.textContent=msg;}},10);
  }}
  function legacyCopy(text,returnFocus){{
    var ta=document.createElement("textarea");
    ta.value=text;
    ta.setAttribute("readonly","");
    ta.style.position="fixed"; ta.style.top="-9999px"; ta.style.left="-9999px";
    document.body.appendChild(ta);
    ta.focus(); ta.select();
    var ok=false;
    try{{ok=document.execCommand("copy");}}catch(e){{ok=false;}}
    document.body.removeChild(ta);
    if(returnFocus&&returnFocus.focus) returnFocus.focus();
    return ok;
  }}
  [].slice.call(document.querySelectorAll("[data-copy-target]")).forEach(function(btn){{
    var timer=null;
    function finish(ok){{
      if(timer) clearTimeout(timer);
      btn.textContent=ok?"Copied":"Copy failed";
      announce(ok?"Snippet copied to clipboard":"Copy failed");
      timer=setTimeout(function(){{btn.textContent="Copy"; timer=null;}},1400);
    }}
    btn.addEventListener("click",function(){{
      var el=document.getElementById(btn.getAttribute("data-copy-target"));
      if(!el) return;
      var text=el.textContent||"";
      if(navigator.clipboard&&navigator.clipboard.writeText){{
        navigator.clipboard.writeText(text).then(function(){{finish(true);}}).catch(function(){{finish(legacyCopy(text,btn));}});
      }}else{{
        finish(legacyCopy(text,btn));
      }}
    }});
  }});{outlook_js}
}})();
</script>
</body>
</html>
"""


def _email_chip(
    text_html: str,
    border_color: str,
    text_color: str,
    cls: str,
    mono: str,
    margin: str,
) -> str:
    return (
        f'<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:{margin};">'
        f'<tr><td class="{cls}" style="border:1px solid {border_color};padding:2px 8px;'
        f'font-family:{mono};font-size:11px;line-height:15px;font-weight:700;'
        f'letter-spacing:0.6px;text-transform:uppercase;color:{text_color};">'
        f"{text_html}</td></tr></table>"
    )


def _render_email_parts(
    data: dict, palette: dict[str, dict[str, str]], counts: dict[str, int]
) -> tuple[str, str]:
    sig_l, ink_l = palette["light"]["signal"], palette["light"]["ink"]
    sig_d, ink_d = palette["dark"]["signal"], palette["dark"]["ink"]

    mono = "Consolas,Menlo,'Courier New',monospace"
    sans = "'Segoe UI',-apple-system,BlinkMacSystemFont,Roboto,Helvetica,Arial,sans-serif"
    inline_code_style = (
        f"font-family:{mono};font-size:13px;background-color:#F0F0ED;"
        "color:#141414;padding:1px 4px;border:1px solid #C4C4BF;"
    )

    pub = _esc(data["publication"])
    issue = _esc(data["issue"])
    issue_upper = _esc(data["issue"].upper())
    date_iso = _esc(data["date"])
    date_human_upper = _esc(_format_date(data["date"]).upper())
    preview = _esc(data["preview"])

    style_block = (
        "<style>"
        ":root{color-scheme:light dark;supported-color-schemes:light dark;}"
        f"table,td,p,h1,h2,h3,a,span,strong{{font-family:{sans};}}"
        "@media only screen and (max-width:600px){"
        '[class~="nl-card"],.nl-card{width:100% !important;}'
        '[class~="nl-stack"],.nl-stack{display:block !important;width:100% !important;}'
        "}"
        "@media (prefers-color-scheme: dark){"
        '[class~="nl-page"]{background-color:transparent !important;background-image:none !important;}'
        '[class~="nl-card"]{background-color:#050505 !important;background-image:none !important;border-color:#454A52 !important;}'
        '[class~="nl-head"]{background-color:#050505 !important;background-image:none !important;border-top-color:'
        + sig_d
        + " !important;border-bottom-color:#454A52 !important;}"
        '[class~="nl-strip"]{background-color:#050505 !important;background-image:none !important;color:#E3E5E8 !important;border-bottom:1px solid #454A52 !important;}'
        '[class~="nl-strip-sig"]{color:'
        + sig_d
        + " !important;}"
        '[class~="nl-panel"]{background-color:#050505 !important;background-image:none !important;border-color:#454A52 !important;}'
        '[class~="nl-sunken"]{background-color:#050505 !important;background-image:none !important;border-color:#454A52 !important;color:#E3E5E8 !important;}'
        '[class~="nl-tp"]{color:#E3E5E8 !important;}'
        '[class~="nl-tm"]{color:#8D939B !important;}'
        '[class~="nl-sig"]{color:'
        + sig_d
        + " !important;}"
        '[class~="nl-link"]{color:'
        + ink_d
        + " !important;}"
        '[class~="nl-ok"]{color:#3FB950 !important;border-color:#3FB950 !important;}'
        '[class~="nl-callout"]{background-color:#050505 !important;background-image:none !important;border-left-color:'
        + sig_d
        + " !important;}"
        '[class~="nl-bar"]{background-color:#050505 !important;background-image:none !important;border-bottom-color:#454A52 !important;}'
        '[class~="nl-btn"]{background-color:#050505 !important;background-image:none !important;border:1px solid '
        + sig_d
        + " !important;}"
        '[class~="nl-btn-a"]{color:#E3E5E8 !important;}'
        '[class~="nl-btn-mark"]{color:'
        + sig_d
        + " !important;}"
        '[class~="nl-rule"]{border-color:#2A2D32 !important;}'
        "}"
        '[data-ogsb] .nl-page{background-color:transparent !important;background-image:none !important;}'
        '[data-ogsb] .nl-card{background-color:#050505 !important;background-image:none !important;border-color:#454A52 !important;}'
        '[data-ogsb] .nl-head{background-color:#050505 !important;background-image:none !important;border-top-color:'
        + sig_d
        + " !important;border-bottom-color:#454A52 !important;}"
        '[data-ogsb] .nl-strip{background-color:#050505 !important;background-image:none !important;color:#E3E5E8 !important;border-bottom:1px solid #454A52 !important;}'
        '[data-ogsb] .nl-strip-sig{color:'
        + sig_d
        + " !important;}"
        '[data-ogsb] .nl-panel{background-color:#050505 !important;background-image:none !important;border-color:#454A52 !important;}'
        '[data-ogsb] .nl-sunken{background-color:#050505 !important;background-image:none !important;border-color:#454A52 !important;color:#E3E5E8 !important;}'
        '[data-ogsb] .nl-callout{background-color:#050505 !important;background-image:none !important;border-left-color:'
        + sig_d
        + " !important;}"
        '[data-ogsb] .nl-bar{background-color:#050505 !important;background-image:none !important;border-bottom-color:#454A52 !important;}'
        '[data-ogsb] .nl-btn{background-color:#050505 !important;background-image:none !important;border:1px solid '
        + sig_d
        + " !important;}"
        '[data-ogsb] .nl-btn-a{color:#E3E5E8 !important;}'
        '[data-ogsb] .nl-btn-mark{color:'
        + sig_d
        + " !important;}"
        '[data-ogsb] .nl-tp{color:#E3E5E8 !important;}'
        '[data-ogsb] .nl-tm{color:#8D939B !important;}'
        '[data-ogsb] .nl-sig{color:'
        + sig_d
        + " !important;}"
        '[data-ogsb] .nl-link{color:'
        + ink_d
        + " !important;}"
        '[data-ogsb] .nl-ok{color:#3FB950 !important;border-color:#3FB950 !important;}'
        '[data-ogsb] .nl-rule{border-color:#2A2D32 !important;}'
        "</style>"
    )

    rows: list[str] = []

    rows.append(
        '<tr><td bgcolor="#F5F5F2" class="nl-head" '
        f'style="background-color:#F5F5F2;border-top:3px solid {sig_l};border-bottom:1px solid #141414;padding:22px 24px;">'
        '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>'
        f'<td class="nl-tm" valign="bottom" style="font-family:{mono};font-size:11px;line-height:16px;letter-spacing:1px;text-transform:uppercase;color:#575757;">'
        f'<span class="nl-sig" style="color:{sig_l};">&#9679;</span> ISSUE {issue_upper} &middot; {date_human_upper}'
        "</td>"
        f'<td class="nl-tm" valign="bottom" align="right" style="font-family:{mono};font-size:11px;line-height:16px;color:#575757;">{date_iso}</td>'
        "</tr></table>"
        f'<h1 class="nl-tp" style="margin:8px 0 0 0;font-family:{mono};font-size:24px;line-height:30px;font-weight:700;color:#141414;">'
        f'<span class="nl-sig" style="color:{sig_l};">&gt; </span>{pub}'
        "</h1>"
        "</td></tr>"
    )

    if data.get("artifact_url"):
        art_url = _esc(data["artifact_url"])
        rows.append(
            '<tr><td bgcolor="#F5F5F2" class="nl-bar" '
            'style="background-color:#F5F5F2;border-bottom:1px dashed #141414;padding:10px 24px;">'
            '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>'
            f'<td class="nl-tm nl-stack" style="font-family:{mono};font-size:12px;line-height:18px;letter-spacing:0.6px;text-transform:uppercase;color:#575757;">'
            "WEB EDITION // INTERACTIVE OPS CONSOLE"
            "</td>"
            '<td align="right" class="nl-stack">'
            f'<a href="{art_url}" class="nl-link" '
            f'style="font-family:{mono};font-size:12px;line-height:18px;font-weight:700;color:{ink_l};text-decoration:underline;">'
            "Read full web edition &rarr;</a>"
            "</td>"
            "</tr></table>"
            "</td></tr>"
        )

    summary_parts = [
        f"{counts['headline']} SPOTLIGHT" if counts["headline"] else None,
        f"{counts['shipped']} SHIPPED" if counts["shipped"] else None,
        f"{counts['tips']} {'TIP' if counts['tips'] == 1 else 'TIPS'}" if counts["tips"] else None,
        f"{counts['coming_soon']} COMING SOON" if counts["coming_soon"] else None,
    ]
    summary_line = " &middot; ".join(p for p in summary_parts if p)

    intro_parts = []
    if data.get("intro"):
        intro_parts.append(
            f'<p class="nl-tp" style="margin:0 0 10px 0;font-family:{sans};font-size:15px;line-height:24px;color:#141414;">'
            f'{_prose_html(data["intro"], inline_code_style, "nl-sunken")}</p>'
        )
    intro_parts.append(
        f'<p class="nl-tm" style="margin:0;font-family:{mono};font-size:11px;line-height:16px;'
        f'letter-spacing:0.8px;text-transform:uppercase;color:#575757;">IN THIS ISSUE // {summary_line}</p>'
    )
    rows.append(
        '<tr><td class="nl-rule" style="padding:18px 24px 16px 24px;border-bottom:1px dashed #C4C4BF;">'
        + "".join(intro_parts)
        + "</td></tr>"
    )

    stat_defs = [
        ("SPOTLIGHT", counts["headline"], "featured release"),
        ("SHIPPED", counts["shipped"], "ready to use"),
        ("TIPS & DEMOS", counts["tips"], "workflows & snippets"),
        ("COMING SOON", counts["coming_soon"], "early previews"),
    ]
    stat_cells = [
        '<td width="25%" valign="top" class="nl-stack" style="width:25%;padding:0 4px 8px 4px;">'
        '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#F5F5F2" class="nl-panel" '
        'style="background-color:#F5F5F2;border:1px dashed #C4C4BF;"><tr><td style="padding:10px 12px;">'
        f'<p class="nl-tm" style="margin:0;font-family:{mono};font-size:10px;line-height:14px;letter-spacing:0.8px;text-transform:uppercase;color:#575757;">{_esc(label)}</p>'
        f'<p class="nl-tp" style="margin:4px 0 2px 0;font-family:{mono};font-size:24px;line-height:28px;font-weight:700;color:#141414;">{val}</p>'
        f'<p class="nl-tm" style="margin:0;font-family:{mono};font-size:11px;line-height:15px;color:#575757;">{_esc(sublabel)}</p>'
        "</td></tr></table></td>"
        for label, val, sublabel in stat_defs
        if val > 0
    ]
    if stat_cells:
        rows.append(
            '<tr><td style="padding:16px 20px 0 20px;">'
            '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>'
            + "".join(stat_cells)
            + "</tr></table></td></tr>"
        )

    if data["headline"]:
        hl = data["headline"]
        tag = _esc((hl["tag"] or "Featured").upper())
        why_html = ""
        if hl.get("why_it_matters"):
            why_html = (
                '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:12px 0 0 0;">'
                f'<tr><td bgcolor="#F5F5F2" class="nl-callout nl-tp" style="background-color:#F5F5F2;border-left:3px solid {sig_l};padding:10px 12px;font-family:{sans};font-size:14px;line-height:21px;color:#141414;">'
                f'<span class="nl-link" style="font-family:{mono};font-size:11px;font-weight:700;letter-spacing:0.8px;text-transform:uppercase;color:{ink_l};">WHY IT MATTERS // </span>'
                f'{_prose_html(hl["why_it_matters"], inline_code_style, "nl-sunken")}'
                "</td></tr></table>"
            )
        proof_html = ""
        if hl.get("proof"):
            proof_html = _email_chip(
                f'&#10003; {_esc(hl["proof"].upper())}',
                "#1A7F37",
                "#1A7F37",
                "nl-ok",
                mono,
                "12px 0 0 0",
            )
        btn_html = ""
        if hl.get("action_url"):
            lbl = _esc((hl.get("action_label") or "Try it").upper())
            btn_html = (
                '<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:14px 0 0 0;"><tr>'
                f'<td bgcolor="#F5F5F2" class="nl-btn" style="background-color:#F5F5F2;border:2px solid {sig_l};padding:9px 16px;">'
                f'<a href="{_esc(hl["action_url"])}" class="nl-btn-a" style="font-family:{mono};font-size:12px;line-height:16px;font-weight:700;letter-spacing:0.8px;text-transform:uppercase;color:{ink_l};text-decoration:none;">'
                f'<span class="nl-btn-mark" style="color:{sig_l};">$ </span>{lbl}</a>'
                "</td></tr></table>"
            )
        rows.append(
            '<tr><td style="padding:22px 24px 0 24px;">'
            f'<h2 class="nl-tp" style="margin:0 0 10px 0;font-family:{mono};font-size:13px;line-height:18px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:#141414;">'
            f'<span class="nl-sig" style="color:{sig_l};">## </span>SPOTLIGHT</h2>'
            '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#FFFFFE" class="nl-panel" style="background-color:#FFFFFE;border:1px dashed #141414;">'
            f'<tr><td bgcolor="#EBEBE6" class="nl-strip" style="background-color:#EBEBE6;border-left:3px solid {sig_l};border-bottom:1px solid #141414;padding:7px 14px;font-family:{mono};font-size:11px;line-height:16px;font-weight:700;letter-spacing:0.8px;text-transform:uppercase;color:#141414;">'
            f'SPOTLIGHT // <span class="nl-strip-sig" style="color:{ink_l};">{tag}</span></td></tr>'
            '<tr><td style="padding:16px;">'
            f'<h3 class="nl-tp" style="margin:0 0 8px 0;font-family:{mono};font-size:18px;line-height:24px;font-weight:700;color:#141414;">{_esc(hl["title"])}</h3>'
            f'<p class="nl-tp" style="margin:0;font-family:{sans};font-size:15px;line-height:23px;color:#141414;">{_prose_html(hl["summary"], inline_code_style, "nl-sunken")}</p>'
            f"{why_html}{proof_html}{btn_html}"
            "</td></tr></table>"
            "</td></tr>"
        )

    if data["shipped"]:
        shipped_cards: list[str] = []
        for item in data["shipped"]:
            tag_line = ""
            if item.get("tag"):
                tag_line = _email_chip(
                    _esc(item["tag"].upper()),
                    "#C4C4BF",
                    "#575757",
                    "nl-tm",
                    mono,
                    "0 0 8px 0",
                )
            proof_line = ""
            if item.get("proof"):
                proof_line = _email_chip(
                    f'&#10003; {_esc(item["proof"].upper())}',
                    "#1A7F37",
                    "#1A7F37",
                    "nl-ok",
                    mono,
                    "8px 0 0 0",
                )
            cta_line = ""
            if item.get("action_url"):
                lbl = _esc(item.get("action_label") or "Learn more")
                cta_line = (
                    f'<p style="margin:8px 0 0 0;font-family:{mono};font-size:12px;line-height:18px;">'
                    f'<a href="{_esc(item["action_url"])}" class="nl-link" style="color:{ink_l};font-weight:700;text-decoration:underline;">{lbl} &rarr;</a></p>'
                )
            shipped_cards.append(
                '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#FFFFFE" class="nl-panel" '
                'style="background-color:#FFFFFE;border:1px dashed #141414;margin:0 0 10px 0;"><tr><td style="padding:14px 16px;">'
                f"{tag_line}"
                f'<h3 class="nl-tp" style="margin:0 0 6px 0;font-family:{mono};font-size:15px;line-height:21px;font-weight:700;color:#141414;">{_esc(item["title"])}</h3>'
                f'<p class="nl-tp" style="margin:0;font-family:{sans};font-size:14px;line-height:22px;color:#141414;">{_prose_html(item["summary"], inline_code_style, "nl-sunken")}</p>'
                f"{proof_line}{cta_line}"
                "</td></tr></table>"
            )
        rows.append(
            '<tr><td style="padding:22px 24px 0 24px;">'
            f'<h2 class="nl-tp" style="margin:0 0 10px 0;font-family:{mono};font-size:13px;line-height:18px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:#141414;">'
            f'<span class="nl-sig" style="color:{sig_l};">## </span>SHIPPED</h2>'
            + "".join(shipped_cards)
            + "</td></tr>"
        )

    if data["tips"]:
        tip_cards: list[str] = []
        for item in data["tips"]:
            code_html = ""
            if item.get("code"):
                code_lbl = _esc((item.get("code_label") or "Command").upper())
                code_html = (
                    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:10px 0 0 0;">'
                    '<tr><td bgcolor="#EBEBE6" class="nl-strip" '
                    f'style="background-color:#EBEBE6;border-left:3px solid {sig_l};border-bottom:1px solid #141414;padding:5px 12px;font-family:{mono};font-size:10px;line-height:14px;font-weight:700;letter-spacing:0.8px;text-transform:uppercase;color:#141414;">'
                    f'SNIPPET // <span class="nl-strip-sig" style="color:{ink_l};">{code_lbl}</span></td></tr>'
                    '<tr><td bgcolor="#F0F0ED" class="nl-sunken" '
                    f'style="background-color:#F0F0ED;border:1px dashed #C4C4BF;border-top:0;padding:10px 12px;font-family:{mono};font-size:12px;line-height:19px;color:#141414;white-space:pre-wrap;word-break:break-word;">'
                    f'{_esc(item["code"])}</td></tr></table>'
                )
            cta_line = ""
            if item.get("action_url"):
                lbl = _esc(item.get("action_label") or "Read docs")
                cta_line = (
                    f'<p style="margin:8px 0 0 0;font-family:{mono};font-size:12px;line-height:18px;">'
                    f'<a href="{_esc(item["action_url"])}" class="nl-link" style="color:{ink_l};font-weight:700;text-decoration:underline;">{lbl} &rarr;</a></p>'
                )
            tip_cards.append(
                '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#FFFFFE" class="nl-panel" '
                'style="background-color:#FFFFFE;border:1px dashed #141414;margin:0 0 10px 0;"><tr><td style="padding:14px 16px;">'
                f'<h3 class="nl-tp" style="margin:0 0 6px 0;font-family:{mono};font-size:15px;line-height:21px;font-weight:700;color:#141414;">{_esc(item["title"])}</h3>'
                f'<p class="nl-tp" style="margin:0;font-family:{sans};font-size:14px;line-height:22px;color:#141414;">{_prose_html(item["summary"], inline_code_style, "nl-sunken")}</p>'
                f"{code_html}{cta_line}"
                "</td></tr></table>"
            )
        rows.append(
            '<tr><td style="padding:16px 24px 0 24px;">'
            f'<h2 class="nl-tp" style="margin:0 0 10px 0;font-family:{mono};font-size:13px;line-height:18px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:#141414;">'
            f'<span class="nl-sig" style="color:{sig_l};">## </span>TIPS &amp; DEMOS</h2>'
            + "".join(tip_cards)
            + "</td></tr>"
        )

    if data["coming_soon"]:
        soon_cards: list[str] = []
        for item in data["coming_soon"]:
            eta_text = f"ETA {_esc(item['eta'].upper())}" if item.get("eta") else "PREVIEW"
            cta_line = ""
            if item.get("action_url"):
                lbl = _esc(item.get("action_label") or "Early access")
                cta_line = (
                    f'<p style="margin:8px 0 0 0;font-family:{mono};font-size:12px;line-height:18px;">'
                    f'<a href="{_esc(item["action_url"])}" class="nl-link" style="color:{ink_l};font-weight:700;text-decoration:underline;">{lbl} &rarr;</a></p>'
                )
            soon_cards.append(
                '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#F5F5F2" class="nl-panel" '
                'style="background-color:#F5F5F2;border:1px dashed #575757;margin:0 0 10px 0;"><tr><td style="padding:14px 16px;">'
                f'<p class="nl-tm" style="margin:0 0 4px 0;font-family:{mono};font-size:11px;line-height:16px;font-weight:700;letter-spacing:0.8px;text-transform:uppercase;color:#575757;">&#9675; {eta_text}</p>'
                f'<h3 class="nl-tp" style="margin:0 0 6px 0;font-family:{mono};font-size:15px;line-height:21px;font-weight:700;color:#141414;">{_esc(item["title"])}</h3>'
                f'<p class="nl-tp" style="margin:0;font-family:{sans};font-size:14px;line-height:22px;color:#141414;">{_prose_html(item["summary"], inline_code_style, "nl-sunken")}</p>'
                f"{cta_line}"
                "</td></tr></table>"
            )
        rows.append(
            '<tr><td style="padding:16px 24px 0 24px;">'
            f'<h2 class="nl-tp" style="margin:0 0 10px 0;font-family:{mono};font-size:13px;line-height:18px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:#141414;">'
            f'<span class="nl-sig" style="color:{sig_l};">## </span>COMING SOON</h2>'
            + "".join(soon_cards)
            + "</td></tr>"
        )

    footer_links: list[str] = []
    if data.get("artifact_url"):
        footer_links.append(
            f'<a href="{_esc(data["artifact_url"])}" class="nl-link" '
            f'style="color:{ink_l};text-decoration:underline;">Web edition</a>'
        )
    if data.get("feedback_url"):
        fb_lbl = _esc(data.get("feedback_label") or "Feedback & pitches")
        footer_links.append(
            f'<a href="{_esc(data["feedback_url"])}" class="nl-link" '
            f'style="color:{ink_l};text-decoration:underline;">{fb_lbl}</a>'
        )
    footer_right = " &middot; ".join(footer_links)

    rows.append(
        '<tr><td style="padding:20px 24px 22px 24px;">'
        '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" class="nl-rule" style="border-top:1px dashed #141414;"><tr>'
        f'<td class="nl-tm nl-stack" style="padding-top:12px;font-family:{mono};font-size:11px;line-height:18px;color:#575757;">{pub} // {issue} &middot; {date_iso}</td>'
        f'<td align="right" class="nl-tm nl-stack" style="padding-top:12px;font-family:{mono};font-size:11px;line-height:18px;color:#575757;">{footer_right}</td>'
        "</tr></table>"
        "</td></tr>"
    )

    card_html = (
        '<table role="presentation" width="680" cellpadding="0" cellspacing="0" border="0" align="center" bgcolor="#FFFFFE" class="nl-card" '
        'style="width:680px;max-width:100%;background-color:#FFFFFE;border:1px solid #141414;">'
        + "".join(rows)
        + "</table>"
    )
    doc = (
        f"<html><head><meta charset=\"utf-8\">{style_block}</head>"
        '<body class="nl-page" style="margin:0;padding:0;background-color:#EAEAE7;">'
        f'<div style="display:none;max-height:0;overflow:hidden;mso-hide:all;font-size:1px;line-height:1px;">{preview}</div>'
        '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#EAEAE7" class="nl-page" style="background-color:#EAEAE7;">'
        '<tr><td align="center" class="nl-page" bgcolor="#EAEAE7" style="padding:20px 10px;background-color:#EAEAE7;">'
        + card_html
        + "</td></tr></table></body></html>"
    )
    return (
        doc.encode("ascii", "xmlcharrefreplace").decode("ascii"),
        card_html.encode("ascii", "xmlcharrefreplace").decode("ascii"),
    )


def _render_email(data: dict, palette: dict[str, dict[str, str]], counts: dict[str, int]) -> str:
    return _render_email_parts(data, palette, counts)[0]


def render(data: dict) -> tuple[str, str, dict]:
    """Validate newsletter JSON and render (artifact_html, email_html, meta)."""
    normalized, brand_name, palette, counts = _validate_data(data)
    email_html, email_fragment = _render_email_parts(normalized, palette, counts)
    plain_text = _render_plain_text(normalized)
    subject = f"{normalized['publication']} — {normalized['issue']}"
    outlook_email = {"subject": subject, "html": email_fragment, "plain": plain_text}
    artifact_html = _render_artifact(normalized, palette, counts, outlook_email)
    meta = {
        "publication": normalized["publication"],
        "issue": normalized["issue"],
        "date": normalized["date"],
        "subject": subject,
        "brand": brand_name,
        "theme": "light + dark (system-following)",
        "counts": counts,
    }
    return artifact_html, email_html, meta


def open_draft(email_path: Path, subject: str) -> None:
    """Open an unsent Microsoft Outlook draft on macOS via AppleScript."""
    try:
        result = subprocess.run(
            ["osascript", "-", str(email_path.resolve()), subject],
            input=DRAFT_SCRIPT,
            capture_output=True,
            text=True,
            check=False,
            timeout=30,
        )
    except subprocess.TimeoutExpired as exc:
        raise RuntimeError(f"osascript timed out after {exc.timeout}s") from exc
    except OSError as exc:
        raise RuntimeError(f"osascript unavailable: {exc}") from exc
    if result.returncode != 0:
        raise RuntimeError(result.stderr.strip() or f"osascript exited {result.returncode}")


def _is_unset(data: dict, key: str) -> bool:
    val = data.get(key)
    return val is None or (isinstance(val, str) and not val.strip())


def _apply_ledger_defaults(data: dict, ledger_path: Path) -> None:
    ledger = json.loads(ledger_path.read_text(encoding="utf-8"))
    if not isinstance(ledger, dict):
        raise NewsletterError("ledger must be a JSON object")
    cfg = ledger.get("config")
    if not isinstance(cfg, dict):
        return
    nl_cfg = cfg.get("newsletter")
    nl_cfg = nl_cfg if isinstance(nl_cfg, dict) else {}

    if _is_unset(data, "publication"):
        if isinstance(nl_cfg.get("name"), str) and nl_cfg["name"].strip():
            data["publication"] = nl_cfg["name"].strip()

    if _is_unset(data, "brand"):
        ledger_brand = nl_cfg.get("brand") or cfg.get("brand")
        if isinstance(ledger_brand, str) and ledger_brand.strip():
            data["brand"] = ledger_brand.strip()

    if _is_unset(data, "feedback_url"):
        if isinstance(nl_cfg.get("feedback_url"), str) and nl_cfg["feedback_url"].strip():
            data["feedback_url"] = nl_cfg["feedback_url"].strip()


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--input", type=Path, required=True, help="Newsletter JSON input file")
    ap.add_argument("--ledger", type=Path, help="Optional curated.json ledger for defaults")
    ap.add_argument("--brand", help="Ops Console brand preset or #RRGGBB hex (overrides JSON/ledger)")
    ap.add_argument("--artifact-url", help="Published web artifact URL for email link bar")
    ap.add_argument("--outlook-draft-url", help="Direct Outlook draft webLink for topbar button")
    ap.add_argument(
        "--no-outlook-draft",
        "--shared",
        dest="no_outlook_draft",
        action="store_true",
        help="Strip any outlook_draft_url from the rendered artifact (use for shared/org-wide publishing)",
    )
    ap.add_argument(
        "--create-outlook-draft",
        action="store_true",
        help="Create an unsent Outlook draft via Graph (outlook_draft.py) and link it in the artifact",
    )
    ap.add_argument("--to", action="append", help="Recipient email for --create-outlook-draft (repeatable or comma-separated)")
    ap.add_argument("--cc", action="append", help="CC email for --create-outlook-draft (repeatable or comma-separated)")
    ap.add_argument("--tenant", help="Entra tenant override for --create-outlook-draft")
    ap.add_argument("--out-artifact", type=Path, required=True, help="Output path for standalone web HTML")
    ap.add_argument("--out-email", type=Path, required=True, help="Output path for Outlook-safe email HTML")
    ap.add_argument("--draft", action="store_true", help="Open an unsent Outlook draft on macOS")
    args = ap.parse_args(argv)

    try:
        if args.no_outlook_draft and args.outlook_draft_url is not None:
            raise NewsletterError("cannot combine --no-outlook-draft/--shared with --outlook-draft-url")
        data = json.loads(args.input.read_text(encoding="utf-8"))
        if not isinstance(data, dict):
            raise NewsletterError("input must be a JSON object")
        if args.ledger is not None:
            _apply_ledger_defaults(data, args.ledger)
        if args.brand is not None:
            data["brand"] = args.brand
        if args.artifact_url is not None:
            data["artifact_url"] = args.artifact_url
        if args.no_outlook_draft:
            data.pop("outlook_draft_url", None)
        elif args.outlook_draft_url is not None:
            data["outlook_draft_url"] = args.outlook_draft_url
        artifact_html, email_html, meta = render(data)
    except (NewsletterError, OSError, ValueError, TypeError) as exc:
        print(f"render_newsletter: {exc}", file=sys.stderr)
        return 2

    draft_url: str | None = None
    if args.create_outlook_draft:
        script_dir = str(Path(__file__).resolve().parent)
        if script_dir not in sys.path:
            sys.path.insert(0, script_dir)
        import outlook_draft

        try:
            tenant = outlook_draft.resolve_tenant(tenant=args.tenant, ledger_path=args.ledger)
            draft = outlook_draft.create_draft(
                meta["subject"],
                email_html,
                to=outlook_draft.split_addrs(args.to),
                cc=outlook_draft.split_addrs(args.cc),
                tenant=tenant,
            )
            draft_url = draft["web_link"]
            if not args.no_outlook_draft:
                data["outlook_draft_url"] = draft_url
                artifact_html, email_html, meta = render(data)
        except (outlook_draft.OutlookDraftError, NewsletterError) as exc:
            print(f"render_newsletter: Outlook Graph draft failed: {exc}", file=sys.stderr)
            return 1

    try:
        args.out_artifact.parent.mkdir(parents=True, exist_ok=True)
        args.out_artifact.write_text(artifact_html, encoding="utf-8")
        args.out_email.parent.mkdir(parents=True, exist_ok=True)
        args.out_email.write_text(email_html, encoding="utf-8")
    except OSError as exc:
        print(f"render_newsletter: cannot write output: {exc}", file=sys.stderr)
        return 2

    if args.draft:
        try:
            open_draft(args.out_email, meta["subject"])
        except (RuntimeError, OSError) as exc:
            print(f"render_newsletter: Outlook draft failed: {exc}", file=sys.stderr)
            return 1

    extra = f", draft_url={draft_url}" if draft_url else ""
    print(
        f"Rendered newsletter {meta['issue']}: artifact={args.out_artifact}, "
        f"email={args.out_email}, brand={meta['brand']}, theme={meta['theme']}{extra}"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
