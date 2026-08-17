/* ============================================================
   FORM Co. — FONT CATALOG
   js/fonts.js
   ------------------------------------------------------------
   30 families spanning sans / display / slab / script / mono /
   novelty. Faces are NOT all loaded up front — the stylesheet
   request in index.html only asks for the families, and the
   browser defers the actual font-file download until a glyph is
   painted in that face. ensureFont() forces that download on
   demand and resolves once the face is genuinely ready, which is
   what stops the first canvas render of a newly-picked font from
   silently falling back to sans-serif.
   ============================================================ */
const FontCatalog = (() => {
  // `stack` is what actually goes into ctx.font / CSS font-family.
  // The generic fallback matters: if a face fails to load, glyphs
  // land in something tonally similar rather than default serif.
  const FONTS = [
    { name: "Collegiate Heavy Outline", stack: "'CollegiateHeavyOutline Medium', sans-serif", cat: "Display" },
    { name: "Collegiate Black Font",      stack: "'CollegiateBlackFLF', sans-serif",          cat: "Display" },
    { name: "Anton",              stack: "'Anton', sans-serif",              cat: "Display" },
    { name: "Bebas Neue",         stack: "'Bebas Neue', sans-serif",         cat: "Display" },
    { name: "Archivo Black",      stack: "'Archivo Black', sans-serif",      cat: "Display" },
    { name: "Alfa Slab One",      stack: "'Alfa Slab One', serif",           cat: "Slab"    },
    { name: "Bungee",             stack: "'Bungee', sans-serif",             cat: "Display" },
    { name: "Righteous",          stack: "'Righteous', sans-serif",          cat: "Display" },
    { name: "Russo One",          stack: "'Russo One', sans-serif",          cat: "Display" },
    { name: "Staatliches",        stack: "'Staatliches', sans-serif",        cat: "Display" },
    { name: "Fjalla One",         stack: "'Fjalla One', sans-serif",         cat: "Display" },
    { name: "Teko",               stack: "'Teko', sans-serif",               cat: "Display" },
    { name: "Rubik Mono One",     stack: "'Rubik Mono One', sans-serif",     cat: "Display" },
    { name: "Black Ops One",      stack: "'Black Ops One', system-ui",       cat: "Display" },
    { name: "Monoton",            stack: "'Monoton', cursive",               cat: "Novelty" },
    { name: "Creepster",          stack: "'Creepster', system-ui",           cat: "Novelty" },
    { name: "Press Start 2P",     stack: "'Press Start 2P', monospace",      cat: "Novelty" },
    { name: "Special Elite",      stack: "'Special Elite', monospace",       cat: "Novelty" },
    { name: "Orbitron",           stack: "'Orbitron', sans-serif",           cat: "Display" },
    { name: "Cinzel",             stack: "'Cinzel', serif",                  cat: "Serif"   },
    { name: "Playfair Display",   stack: "'Playfair Display', serif",        cat: "Serif"   },
    { name: "Abril Fatface",      stack: "'Abril Fatface', serif",           cat: "Serif"   },
    { name: "Pacifico",           stack: "'Pacifico', cursive",              cat: "Script"  },
    { name: "Lobster",            stack: "'Lobster', cursive",               cat: "Script"  },
    { name: "Permanent Marker",   stack: "'Permanent Marker', cursive",      cat: "Script"  },
    { name: "Rock Salt",          stack: "'Rock Salt', cursive",             cat: "Script"  },
    { name: "Shadows Into Light", stack: "'Shadows Into Light', cursive",    cat: "Script"  },
    { name: "Caveat",             stack: "'Caveat', cursive",                cat: "Script"  },
    { name: "Montserrat",         stack: "'Montserrat', sans-serif",         cat: "Sans"    },
    { name: "Poppins",            stack: "'Poppins', sans-serif",            cat: "Sans"    },
    { name: "Oswald",             stack: "'Oswald', sans-serif",             cat: "Sans"    },
    { name: "Inter",              stack: "'Inter', sans-serif",              cat: "Sans"    },
  ];

  const byName = new Map(FONTS.map((f) => [f.name, f]));

  // Not every family ships every weight. Asking for 700 on a
  // single-weight display face makes the browser synthesise a fake
  // bold, which prints badly — so the picker only offers a bold
  // toggle for families that genuinely have one.
  const SINGLE_WEIGHT = new Set([
    "Collegiate Heavy Outline", "Collegiate Black Font",
    "Anton", "Bebas Neue", "Archivo Black", "Alfa Slab One", "Bungee",
    "Righteous", "Russo One", "Staatliches", "Rubik Mono One",
    "Black Ops One", "Monoton", "Creepster", "Press Start 2P",
    "Special Elite", "Abril Fatface", "Pacifico", "Lobster",
    "Permanent Marker", "Rock Salt", "Shadows Into Light",
  ]);

  const loaded = new Map(); // name -> Promise<boolean>

  function get(name) {
    return byName.get(name) || FONTS[0];
  }

  function hasBold(name) {
    return !SINGLE_WEIGHT.has(name);
  }

  /* Force the face to download and resolve only once it is usable.
     document.fonts.load() takes a CSS font shorthand, and the size
     in it is irrelevant to which file gets fetched — it just has to
     parse. Results are memoised so switching back to a font is
     instant. Never rejects: a failed webfont should degrade to the
     fallback stack, not break text rendering entirely. */
  function ensureFont(name, weight = 400) {
    const key = name + "@" + weight;
    if (loaded.has(key)) return loaded.get(key);

    const font = get(name);
    const spec = `${weight} 32px ${font.stack}`;

    const p = (document.fonts && document.fonts.load
      ? document.fonts.load(spec, "AaBbGg123")
      : Promise.resolve()
    )
      .then(() => (document.fonts ? document.fonts.check(spec) : true))
      .catch((err) => {
        console.warn("[Studio] font load failed:", name, err);
        return false;
      });

    loaded.set(key, p);
    return p;
  }

  /* Preload a handful so the picker doesn't open to a wall of
     identical fallback text. The rest load as their rows scroll
     into view (see the IntersectionObserver in script.js). */
  function preloadCommon() {
    ["Anton", "Bebas Neue", "Montserrat", "Pacifico", "Permanent Marker"]
      .forEach((n) => ensureFont(n));
  }

  return { FONTS, get, hasBold, ensureFont, preloadCommon };
})();
