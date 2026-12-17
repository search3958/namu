// NaeCSS — CSS minify / beautify, written entirely in Wren.
//
// The UI only shows what this program computes. Parsing, whitespace and comment
// removal, selector / value compaction, zero-unit and colour shortening,
// duplicate removal, indentation, byte accounting and timing all happen here.
//
// Parse tree: every node is a List.
//   ["comment", text]
//   ["decl", text]                     one declaration or at-rule statement
//   ["block", prelude, items]          a rule / at-rule block

var CP_TAB = 9
var CP_LF = 10
var CP_FF = 12
var CP_CR = 13
var CP_SPACE = 32
var CP_BANG = 33
var CP_HASH = 35
var CP_STAR = 42
var CP_PLUS = 43
var CP_COMMA = 44
var CP_MINUS = 45
var CP_DOT = 46
var CP_SLASH = 47
var CP_COLON = 58
var CP_EQ = 61
var CP_GT = 62
var CP_LT = 60
var CP_LBRACKET = 91
var CP_BSLASH = 92
var CP_RBRACKET = 93
var CP_LBRACE = 123
var CP_RBRACE = 125
var CP_TILDE = 126
var CP_DQUOTE = 34
var CP_SQUOTE = 39
var CP_LPAREN = 40
var CP_RPAREN = 41
var CP_SEMI = 59

var HEX = "0123456789abcdefABCDEF"
var LENGTH_UNITS = ["px", "em", "rem", "ex", "ch", "vw", "vh", "vmin", "vmax", "cm", "mm", "in", "pt", "pc", "q"]

/// ASCII lower-case; Wren has no built-in case conversion.
class Text {
  static lower(text) {
    var out = []
    for (c in text.codePoints) {
      if (c >= 65 && c <= 90) {
        out.add(String.fromCodePoint(c + 32))
      } else {
        out.add(String.fromCodePoint(c))
      }
    }
    return out.join()
  }

  static join(cps) {
    var parts = []
    for (c in cps) parts.add(String.fromCodePoint(c))
    return parts.join()
  }

  static isSpace(c) {
    return c == CP_SPACE || c == CP_TAB || c == CP_LF || c == CP_CR || c == CP_FF
  }

  static trim(cps) {
    var start = 0
    var end = cps.count - 1
    while (start <= end && isSpace(cps[start])) start = start + 1
    while (end >= start && isSpace(cps[end])) end = end - 1
    if (end < start) return []
    return cps[start..end]
  }
}

/// Splits `cps` at the first `sep` outside strings, parentheses and brackets.
class Splitter {
  static first(cps, sep) {
    var before = []
    var depth = 0
    var quote = -1
    var i = 0
    var n = cps.count
    while (i < n) {
      var c = cps[i]
      if (quote >= 0) {
        before.add(c)
        if (c == CP_BSLASH && i + 1 < n) {
          before.add(cps[i + 1])
          i = i + 2
          continue
        }
        if (c == quote) quote = -1
        i = i + 1
        continue
      }
      if (c == CP_DQUOTE || c == CP_SQUOTE) {
        quote = c
        before.add(c)
        i = i + 1
        continue
      }
      if (c == CP_LPAREN || c == CP_LBRACKET) depth = depth + 1
      if (c == CP_RPAREN || c == CP_RBRACKET) {
        if (depth > 0) depth = depth - 1
      }
      if (c == sep && depth == 0) return [before, cps[(i + 1)..-1]]
      before.add(c)
      i = i + 1
    }
    return [before]
  }

  static all(cps, sep) {
    var parts = []
    var current = []
    var depth = 0
    var quote = -1
    var i = 0
    var n = cps.count
    while (i < n) {
      var c = cps[i]
      if (quote >= 0) {
        current.add(c)
        if (c == CP_BSLASH && i + 1 < n) {
          current.add(cps[i + 1])
          i = i + 2
          continue
        }
        if (c == quote) quote = -1
        i = i + 1
        continue
      }
      if (c == CP_DQUOTE || c == CP_SQUOTE) {
        quote = c
        current.add(c)
        i = i + 1
        continue
      }
      if (c == CP_LPAREN || c == CP_LBRACKET) depth = depth + 1
      if (c == CP_RPAREN || c == CP_RBRACKET) {
        if (depth > 0) depth = depth - 1
      }
      if (c == sep && depth == 0) {
        parts.add(current)
        current = []
        i = i + 1
        continue
      }
      current.add(c)
      i = i + 1
    }
    parts.add(current)
    return parts
  }
}

/// Copies a quoted literal starting at `i` into `out`; returns the next index.
class Literal {
  static copy(cps, i, out) {
    var quote = cps[i]
    out.add(quote)
    var k = i + 1
    var n = cps.count
    while (k < n) {
      var c = cps[k]
      if (c == CP_BSLASH) {
        out.add(c)
        k = k + 1
        if (k < n) {
          out.add(cps[k])
          k = k + 1
        }
        continue
      }
      out.add(c)
      k = k + 1
      if (c == quote) break
    }
    return k
  }
}

class CssParser {
  construct new(source) {
    _src = source.codePoints.toList
    _n = _src.count
    _i = 0
    _warnings = []
  }

  warnings { _warnings }

  parse() { itemsOf(false) }

  charAt(offset) {
    var k = _i + offset
    if (k < 0 || k >= _n) return -1
    return _src[k]
  }

  skipSpace() {
    while (_i < _n && Text.isSpace(_src[_i])) _i = _i + 1
  }

  skipComment() {
    _i = _i + 2
    while (_i < _n) {
      if (_src[_i] == CP_STAR && charAt(1) == CP_SLASH) {
        _i = _i + 2
        return
      }
      _i = _i + 1
    }
  }

  readComment() {
    var start = _i
    skipComment()
    return Text.join(_src[start..._i])
  }

  itemsOf(inBlock) {
    var items = []
    while (_i < _n) {
      skipSpace()
      if (_i >= _n) break
      var c = _src[_i]
      if (c == CP_RBRACE) {
        _i = _i + 1
        if (!inBlock) _warnings.add("unexpected '}'")
        return items
      }
      if (c == CP_SLASH && charAt(1) == CP_STAR) {
        items.add(["comment", readComment()])
        continue
      }
      var chunk = readChunk()
      skipSpace()
      if (_i < _n && _src[_i] == CP_LBRACE) {
        _i = _i + 1
        var inner = itemsOf(true)
        items.add(["block", collapseCps(chunk), inner])
        continue
      }
      if (_i < _n && _src[_i] == CP_SEMI) {
        _i = _i + 1
        var text = collapseCps(chunk)
        if (text.count > 0) items.add(["decl", text])
        continue
      }
      var text = collapseCps(chunk)
      if (text.count > 0) items.add(["decl", text])
      if (_i >= _n) break
    }
    if (inBlock && _i >= _n) _warnings.add("unclosed block")
    return items
  }

  readChunk() {
    var out = []
    var depth = 0
    while (_i < _n) {
      var c = _src[_i]
      if (c == CP_DQUOTE || c == CP_SQUOTE) {
        copyQuoted(out)
        continue
      }
      if (c == CP_BSLASH) {
        out.add(c)
        _i = _i + 1
        if (_i < _n) {
          out.add(_src[_i])
          _i = _i + 1
        }
        continue
      }
      if (c == CP_SLASH && charAt(1) == CP_STAR) {
        var start = _i
        skipComment()
        var k = start
        while (k < _i) {
          out.add(_src[k])
          k = k + 1
        }
        continue
      }
      if (depth == 0 && (c == CP_LBRACE || c == CP_RBRACE || c == CP_SEMI)) break
      if (c == CP_LPAREN || c == CP_LBRACKET) depth = depth + 1
      if (c == CP_RPAREN || c == CP_RBRACKET) {
        if (depth > 0) depth = depth - 1
      }
      out.add(c)
      _i = _i + 1
    }
    return out
  }

  copyQuoted(out) {
    var quote = _src[_i]
    out.add(quote)
    _i = _i + 1
    while (_i < _n) {
      var c = _src[_i]
      if (c == CP_BSLASH) {
        out.add(c)
        _i = _i + 1
        if (_i < _n) {
          out.add(_src[_i])
          _i = _i + 1
        }
        continue
      }
      out.add(c)
      _i = _i + 1
      if (c == quote) break
    }
  }

  /// Whitespace collapse + comment removal that keeps quoted literals intact.
  collapseCps(cps) {
    var out = []
    var n = cps.count
    var i = 0
    var pending = false
    while (i < n) {
      var c = cps[i]
      if (c == CP_SLASH && i + 1 < n && cps[i + 1] == CP_STAR) {
        i = i + 2
        while (i < n) {
          if (cps[i] == CP_STAR && i + 1 < n && cps[i + 1] == CP_SLASH) {
            i = i + 2
            break
          }
          i = i + 1
        }
        if (out.count > 0) pending = true
        continue
      }
      if (Text.isSpace(c)) {
        if (out.count > 0) pending = true
        i = i + 1
        continue
      }
      if (pending) {
        out.add(CP_SPACE)
        pending = false
      }
      if (c == CP_DQUOTE || c == CP_SQUOTE) {
        i = Literal.copy(cps, i, out)
        continue
      }
      out.add(c)
      i = i + 1
    }
    return Text.join(Text.trim(out))
  }
}

class CssMinifier {
  construct new() {
    _warnings = []
  }

  warnings { _warnings }

  write(items) { itemsOf(items) }

  itemsOf(items) {
    var out = []
    var previousKind = ""
    for (item in items) {
      var kind = item[0]
      var text = ""
      if (kind == "decl") {
        text = declOf(item[1])
        if (text.count == 0) continue
      } else if (kind == "block") {
        var inner = itemsOf(item[2])
        if (inner.count == 0) continue
        text = "%(preludeOf(item[1])){%(inner)}"
      } else if (kind == "comment") {
        var comment = item[1]
        if (!comment.startsWith("/*!")) continue
        text = comment
      }
      if (out.count > 0 && previousKind == "decl") out.add(";")
      out.add(text)
      previousKind = kind
    }
    return out.join()
  }

  declOf(text) {
    var cps = text.codePoints.toList
    var parts = Splitter.first(cps, CP_COLON)
    if (parts.count == 1) return valueOf(Text.trim(cps))
    var name = Text.join(Text.trim(parts[0])).trim()
    var value = Text.join(Text.trim(parts[1])).trim()
    if (name.count == 0 || value.count == 0) return ""
    var minified = valueOf(value.codePoints.toList)
    if (minified.count == 0) return ""
    return "%(name):%(minified)"
  }

  preludeOf(text) {
    var out = compactCps(text.codePoints.toList, true)
    return Text.join(out)
  }

  valueOf(cps) {
    var compacted = compactCps(cps, false)
    var text = Text.join(compacted)
    var mathGuard = text.contains("calc(") || text.contains("min(") || text.contains("max(") || text.contains("clamp(") || text.contains("var(")
    var out = []
    var n = compacted.count
    var i = 0
    while (i < n) {
      var c = compacted[i]
      if (c == CP_HASH) {
        i = colorOf(compacted, i, out)
        continue
      }
      if (c == CP_BANG) {
        while (out.count > 0 && out[out.count - 1] == CP_SPACE) out.removeAt(out.count - 1)
        out.add(c)
        i = i + 1
        while (i < n && Text.isSpace(compacted[i])) i = i + 1
        continue
      }
      out.add(c)
      i = i + 1
    }
    var result = Text.join(out)
    if (!mathGuard) result = numbersOf(result, true)
    if (mathGuard) result = numbersOf(result, false)
    return result
  }

  /// Collapses whitespace and drops it around punctuation.
  /// `isPrelude` also compacts selectors / media queries (`>`, `+`, `~`, `:`).
  compactCps(cps, isPrelude) {
    var out = []
    var n = cps.count
    var i = 0
    var pending = false
    var dropNext = false
    while (i < n) {
      var c = cps[i]
      if (Text.isSpace(c)) {
        if (out.count > 0 && !dropNext) pending = true
        i = i + 1
        continue
      }
      if (c == CP_DQUOTE || c == CP_SQUOTE) {
        if (pending) out.add(CP_SPACE)
        pending = false
        dropNext = false
        i = Literal.copy(cps, i, out)
        continue
      }
      var tightBefore = c == CP_COMMA || c == CP_RPAREN
      var tightAfter = c == CP_COMMA || c == CP_LPAREN
      if (isPrelude) {
        if (c == CP_GT || c == CP_PLUS || c == CP_TILDE || c == CP_COLON) {
          tightBefore = true
          tightAfter = true
        }
      } else if (c == CP_SLASH) {
        tightBefore = true
        tightAfter = true
      }
      if (tightBefore) {
        while (out.count > 0 && out[out.count - 1] == CP_SPACE) out.removeAt(out.count - 1)
        pending = false
      } else if (pending) {
        out.add(CP_SPACE)
        pending = false
      }
      out.add(c)
      dropNext = tightAfter
      i = i + 1
    }
    while (out.count > 0 && out[out.count - 1] == CP_SPACE) out.removeAt(out.count - 1)
    return out
  }

  colorOf(cps, i, out) {
    var n = cps.count
    var j = i + 1
    var hex = []
    while (j < n && HEX.contains(String.fromCodePoint(cps[j]))) {
      hex.add(cps[j])
      j = j + 1
    }
    var size = hex.count
    if (size != 3 && size != 4 && size != 6 && size != 8) {
      out.add(CP_HASH)
      return i + 1
    }
    var lowered = []
    for (c in hex) lowered.add(Text.lower(String.fromCodePoint(c)).codePoints.toList[0])
    var short = false
    if (size == 6) {
      short = lowered[0] == lowered[1] && lowered[2] == lowered[3] && lowered[4] == lowered[5]
    } else if (size == 8) {
      short = lowered[0] == lowered[1] && lowered[2] == lowered[3] && lowered[4] == lowered[5] && lowered[6] == lowered[7]
    }
    out.add(CP_HASH)
    if (short) {
      out.add(lowered[0])
      out.add(lowered[2])
      out.add(lowered[4])
      if (size == 8) out.add(lowered[6])
    } else {
      for (c in lowered) out.add(c)
    }
    return j
  }

  numbersOf(text, allowZeroUnits) {
    var cps = text.codePoints.toList
    var out = []
    var n = cps.count
    var i = 0
    while (i < n) {
      var c = cps[i]
      var previous = -1
      if (out.count > 0) previous = out[out.count - 1]
      var boundary = previous == -1 || Text.isSpace(previous) || previous == CP_LPAREN || previous == CP_COMMA || previous == CP_SLASH || previous == CP_COLON || previous == CP_MINUS || previous == CP_PLUS || previous == CP_STAR || previous == CP_EQ || previous == CP_GT || previous == CP_LT
      if (((c >= 48 && c <= 57) || c == CP_DOT) && boundary) {
        var start = i
        var j = i
        while (j < n && ((cps[j] >= 48 && cps[j] <= 57) || cps[j] == CP_DOT)) j = j + 1
        var u = j
        var hasUnit = false
        while (u < n && ((cps[u] >= 97 && cps[u] <= 122) || (cps[u] >= 65 && cps[u] <= 90))) {
          u = u + 1
          hasUnit = true
        }
        var numberText = Text.join(cps[start...j])
        var unitText = Text.lower(Text.join(cps[j...u]))
        if (allowZeroUnits && hasUnit && isZero(numberText) && LENGTH_UNITS.contains(unitText)) {
          out.add(48)
          i = u
          continue
        }
        if (numberText.startsWith("0.") && numberText.count > 2) {
          var k = start + 1
          while (k < u) {
            out.add(cps[k])
            k = k + 1
          }
          i = u
          continue
        }
        var k2 = start
        while (k2 < u) {
          out.add(cps[k2])
          k2 = k2 + 1
        }
        i = u
        continue
      }
      out.add(c)
      i = i + 1
    }
    return Text.join(out)
  }

  isZero(numberText) {
    if (numberText.count == 0) return false
    for (c in numberText.codePoints) {
      if (c != 48 && c != CP_DOT) return false
    }
    return true
  }
}

class CssBeautifier {
  construct new(indentSize) {
    _indentSize = indentSize
    _lines = []
  }

  write(items) {
    writeItems(items, 0)
    return _lines.join("\n") + "\n"
  }

  pad(depth) {
    return " " * (depth * _indentSize)
  }

  writeItems(items, depth) {
    var previousKind = ""
    for (item in items) {
      var kind = item[0]
      if (kind == "comment") {
        if (previousKind == "block") _lines.add("")
        _lines.add(pad(depth) + item[1])
        previousKind = "comment"
        continue
      }
      if (kind == "decl") {
        var line = declLine(item[1])
        if (line.count == 0) continue
        if (previousKind == "block") _lines.add("")
        _lines.add(pad(depth) + line)
        previousKind = "decl"
        continue
      }
      if (previousKind != "") _lines.add("")
      writeBlock(item[1], item[2], depth)
      previousKind = "block"
    }
  }

  writeBlock(prelude, items, depth) {
    var opened = false
    if (prelude.startsWith("@")) {
      _lines.add(pad(depth) + prelude + " {")
      opened = true
    } else {
      var selectors = Splitter.all(prelude.codePoints.toList, CP_COMMA)
      var index = 0
      for (selector in selectors) {
        var text = Text.join(Text.trim(selector))
        index = index + 1
        if (text.count == 0) continue
        var line = pad(depth) + text
        if (index < selectors.count) line = line + ","
        if (index >= selectors.count) line = line + " {"
        _lines.add(line)
        opened = true
      }
    }
    if (!opened) _lines.add(pad(depth) + "{")
    writeItems(items, depth + 1)
    _lines.add(pad(depth) + "}")
  }

  declLine(text) {
    var cps = text.codePoints.toList
    var parts = Splitter.first(cps, CP_COLON)
    if (parts.count == 1) {
      var raw = Text.join(Text.trim(cps))
      if (raw.count == 0) return ""
      return raw + ";"
    }
    var name = Text.join(Text.trim(parts[0])).trim()
    var value = Text.join(Text.trim(parts[1])).trim()
    if (name.count == 0) return ""
    if (value.count == 0) return "%(name):;"
    return "%(name): %(value);"
  }
}

class CssDeduper {
  construct new() {
    _removed = 0
  }

  removed { _removed }

  run(items) {
    var seen = {}
    var result = []
    for (item in items) {
      var kind = item[0]
      if (kind == "decl" || kind == "comment") {
        result.add(item)
        continue
      }
      var block = ["block", item[1], run(item[2])]
      var signature = CssMinifier.new().write([block])
      if (signature.count == 0) continue
      if (seen.containsKey(signature)) {
        _removed = _removed + 1
        continue
      }
      seen[signature] = true
      result.add(block)
    }
    return result
  }
}

class App {
  construct new() {
    _mode = "compress"
    _lastResult = ""
    _fileName = ""
    _processed = false
    _originalBytes = 0
    _outputBytes = 0
    _reduction = 0
    _elapsed = 0
    _warningCount = 0
    _removedCount = 0
    _statusKey = "status.inputEmpty"
    _statusArg = ""
    _locale = "ja"
    _preferred = ""
    _hintTarget = ""
    _preferred = canonical(I18n.locale)
    loadSettings()
    detectLocale()
    setFileText()
    setMetaText()
    refreshStatus()
    UI.hide("fileSignal")
    UI.hide("localeSignal")
    UI.hide("langSheet")
  }

  // --- startup ---------------------------------------------------------------

  loadSettings() {
    var indent = Storage.get("indent")
    if (indent != "4") indent = "2"
    UI.set("indent", indent)
    UI.set("duplicates", Storage.get("duplicates") == "true")
  }

  canonical(locale) {
    var text = Text.lower(locale.trim())
    if (text == "ja" || text.startsWith("ja-")) return "ja"
    if (text == "en" || text.startsWith("en-")) return "en"
    if (text == "ko-kp" || text.startsWith("ko-kp-")) return "ko-KP"
    if (text == "ko" || text.startsWith("ko-")) return "ko"
    if (text == "zh-tw" || text == "zh-hk" || text == "zh-mo" || text.startsWith("zh-hant")) return "zh-TW"
    if (text == "zh" || text.startsWith("zh-")) return "zh-CN"
    return ""
  }

  queryLocale() {
    var query = Location.search()
    if (query == "") return ""
    var text = query
    if (text.startsWith("?")) text = text[1..-1]
    for (part in text.split("&")) {
      var pair = part.split("=")
      if (pair.count >= 2 && pair[0] == "lang") return pair[1]
    }
    return ""
  }

  /// URL (?lang=) -> saved setting -> browser language -> Japanese.
  detectLocale() {
    var target = canonical(queryLocale())
    if (target == "") target = preferredLocale()
    if (target == "") target = "ja"
    applyLocale(target)
  }

  /// The language this visitor would use without ?lang=: the saved choice
  /// (the app's own, or the site-wide selectedLang passed in by the page),
  /// then the browser's language.
  preferredLocale() {
    var target = canonical(Storage.get("locale"))
    if (target == "") target = _preferred
    return target
  }

  /// Switches the catalog and everything that is shown from it.
  applyLocale(locale) {
    _locale = locale
    I18n.setLocale(locale)
    refreshTexts()
    refreshLanguageUi()
  }

  // --- text ------------------------------------------------------------------

  textOf(key, argument) {
    var pattern = I18n.t(key)
    if (argument == null) return pattern
    return pattern.replace("\%s", argument.toString)
  }

  refreshStatus() {
    UI.set("status", textOf(_statusKey, _statusArg))
  }

  setStatus(key) {
    _statusKey = key
    _statusArg = ""
    refreshStatus()
  }

  setStatusArg(key, argument) {
    _statusKey = key
    _statusArg = argument
    refreshStatus()
  }

  setFileText() {
    if (_fileName == "") {
      UI.set("fileStatus", I18n.t("file.none"))
    } else {
      UI.set("fileStatus", textOf("file.editing", _fileName))
    }
  }

  groupOf(number) {
    var text = number.toString
    var negative = text.startsWith("-")
    if (negative) text = text[1..-1]
    var out = []
    var total = text.count
    var index = 0
    for (character in text) {
      out.add(character)
      index = index + 1
      var remaining = total - index
      if (remaining > 0 && remaining % 3 == 0) out.add(",")
    }
    var result = out.join()
    if (negative) result = "-" + result
    return result
  }

  fixed(value) {
    var rounded = (value * 10).round / 10
    var text = rounded.toString
    if (!text.contains(".")) text = "%(text).0"
    return text
  }

  setMetaText() {
    if (!_processed) {
      UI.set("resultMeta", I18n.t("result.notProcessed"))
      return
    }
    var modeLabel = I18n.t(_mode == "compress" ? "meta.modeCompress" : "meta.modeFormat")
    var from = textOf("meta.size", groupOf(_originalBytes))
    var to = textOf("meta.size", groupOf(_outputBytes))
    var extra = ""
    if (_mode == "compress") extra = " / " + textOf("meta.reduction", fixed(_reduction))
    var timing = " / " + textOf("meta.time", fixed(_elapsed))
    var removed = ""
    if (_removedCount > 0) removed = " / " + textOf("meta.removed", groupOf(_removedCount))
    var warn = ""
    if (_warningCount > 0) warn = " / " + textOf("meta.warning", groupOf(_warningCount))
    UI.set("resultMeta", "%(modeLabel): %(from) → %(to)%(extra)%(timing)%(removed)%(warn)")
  }

  refreshTexts() {
    setFileText()
    setMetaText()
    refreshStatus()
  }

  // --- events ----------------------------------------------------------------

  // --- language (the original page-per-language way) --------------------------

  /// Name of a language written in that language, like the old pages showed it.
  languageName(locale) {
    if (locale == "en") return "English"
    if (locale == "ko") return "한국어"
    if (locale == "ko-KP") return "조선어"
    if (locale == "zh-CN") return "简体中文"
    if (locale == "zh-TW") return "繁體中文"
    return "日本語"
  }

  /// "日本語で使用できます" / "Available in English" ... written in the offered
  /// language, so the hint speaks to the visitor, exactly like the old page.
  languageInvite(locale) {
    var name = languageName(locale)
    if (locale == "en") return "Available in %(name)"
    if (locale == "ko") return "%(name)로 사용할 수 있습니다"
    if (locale == "ko-KP") return "%(name)로 사용할수 있습니다"
    if (locale == "zh-CN") return "%(name)可用"
    if (locale == "zh-TW") return "可使用%(name)"
    return "%(name)で使用できます"
  }

  languageAction(locale) {
    var name = languageName(locale)
    if (locale == "en") return "Switch to %(name)"
    if (locale == "ko") return "%(name)로 전환"
    if (locale == "ko-KP") return "%(name)로 전환"
    if (locale == "zh-CN") return "切换到%(name)"
    if (locale == "zh-TW") return "切換至%(name)"
    return "%(name)に切り替える"
  }

  /// Shows the hint only while the visitor's own language differs, and marks
  /// the active row of the language sheet.
  refreshLanguageUi() {
    var preferred = preferredLocale()
    if (preferred != "" && preferred != _locale) {
      _hintTarget = preferred
      UI.set("langHintText", languageInvite(preferred))
      UI.set("langHintSwitch", languageAction(preferred))
      UI.show("langHint")
    } else {
      _hintTarget = ""
      UI.hide("langHint")
    }
    markLanguage(_locale)
  }

  /// The language sheet lists all six names in the active language; the active
  /// one is ticked, like the language page the site has always had.
  markLanguage(locale) {
    var rows = [
      ["langRowJa", "lang.nameJa", "ja"],
      ["langRowEn", "lang.nameEn", "en"],
      ["langRowKo", "lang.nameKo", "ko"],
      ["langRowKp", "lang.nameKoKp", "ko-KP"],
      ["langRowZhCn", "lang.nameZhCn", "zh-CN"],
      ["langRowZhTw", "lang.nameZhTw", "zh-TW"]
    ]
    for (row in rows) {
      var label = I18n.t(row[1])
      if (row[2] == locale) label = "✓ " + label
      UI.set(row[0], label)
    }
  }

  chooseLocale(locale) {
    var target = canonical(locale)
    if (target == "") return
    Storage.set("locale", target)
    applyLocale(target)
    UI.set("langOpen", false)
  }

  usePreferredLanguage() {
    if (_hintTarget == "") return
    chooseLocale(_hintTarget)
  }

  openLanguages() {
    UI.set("langOpen", true)
  }

  closeLanguages() {
    UI.set("langOpen", false)
  }

  langSheetChanged() {}

  langJa() { chooseLocale("ja") }
  langEn() { chooseLocale("en") }
  langKo() { chooseLocale("ko") }
  langKp() { chooseLocale("ko-KP") }
  langZhCn() { chooseLocale("zh-CN") }
  langZhTw() { chooseLocale("zh-TW") }

  indentChanged() {
    var indent = UI.get("indent")
    if (indent != "4") indent = "2"
    Storage.set("indent", indent)
    if (_mode == "format") process()
    setStatusArg("settings.indentChanged", indent)
  }

  duplicatesChanged() {
    var enabled = UI.get("duplicates") == "true"
    Storage.set("duplicates", enabled.toString)
    process()
    if (enabled) {
      setStatus("settings.dupOn")
    } else {
      setStatus("settings.dupOff")
    }
  }

  modeChanged() {
    var mode = UI.get("mode")
    if (mode != "compress" && mode != "format") return
    _mode = mode
    process()
  }

  inputChanged() {
    process()
  }

  /// The host page reports the opened file name through a hidden field.
  fileSignalChanged() {
    _fileName = UI.get("fileSignal")
    setFileText()
    if (_fileName != "") setStatusArg("toast.fileLoaded", _fileName)
  }

  /// The file picker belongs to the host page (mosaicboard has no file API);
  /// this handler exists so pressing the button is a normal, handled click and
  /// the host's own listener opens the picker.
  openFile() {}

  /// The site-wide language choice (`selectedLang` in localStorage) arrives
  /// from the host page, so the header and the app start in the same language.
  /// An explicit ?lang= in the URL always wins.
  localeSignalChanged() {
    if (queryLocale() != "") return
    var locale = canonical(UI.get("localeSignal"))
    if (locale == "") return
    Storage.set("locale", locale)
    applyLocale(locale)
  }

  clearInput() {
    _fileName = ""
    UI.set("cssInput", "")
    UI.set("fileSignal", "")
    clearOutput()
    setFileText()
    setStatus("status.inputEmpty")
  }

  // --- processing ------------------------------------------------------------

  process() {
    var css = UI.get("cssInput")
    if (css.trim() == "") {
      clearOutput()
      setStatus("status.inputEmpty")
      return
    }
    var mode = UI.get("mode")
    if (mode == "compress" || mode == "format") _mode = mode
    var removeDuplicates = UI.get("duplicates") == "true"
    var indent = 2
    if (UI.get("indent") == "4") indent = 4

    var started = System.clock
    var warnings = 0
    var removed = 0
    var output = ""
    var parser = CssParser.new(css)
    var items = parser.parse()
    warnings = warnings + parser.warnings.count
    if (removeDuplicates) {
      var deduper = CssDeduper.new()
      items = deduper.run(items)
      removed = deduper.removed
    }
    if (_mode == "compress") {
      var minifier = CssMinifier.new()
      output = minifier.write(items)
      warnings = warnings + minifier.warnings.count
    } else {
      var beautifier = CssBeautifier.new(indent)
      output = beautifier.write(items)
    }
    var elapsed = (System.clock - started) * 1000

    _lastResult = output
    _processed = true
    _originalBytes = css.bytes.count
    _outputBytes = output.bytes.count
    _reduction = 0
    if (_originalBytes > 0) _reduction = ((_originalBytes - _outputBytes) / _originalBytes) * 100
    _elapsed = elapsed
    _warningCount = warnings
    _removedCount = removed

    UI.set("cssOutput", output)
    DOM.setAttr("copyResult", "disabled", false)
    DOM.setAttr("downloadResult", "disabled", false)
    setMetaText()
    if (_mode == "compress") {
      setStatus("status.compressed")
    } else {
      setStatus("status.formatted")
    }
  }

  clearOutput() {
    _lastResult = ""
    _processed = false
    _originalBytes = 0
    _outputBytes = 0
    _reduction = 0
    _elapsed = 0
    _warningCount = 0
    _removedCount = 0
    UI.set("cssOutput", "")
    DOM.setAttr("copyResult", "disabled", true)
    DOM.setAttr("downloadResult", "disabled", true)
    setMetaText()
  }

  // --- result actions --------------------------------------------------------

  copyResult() {
    if (_lastResult.count == 0) {
      setStatus("status.inputEmpty")
      return
    }
    Clipboard.writeText(_lastResult, "onCopied", "onCopyFailed")
  }

  onCopied() {
    UI.toast(I18n.t("toast.copied"))
    setStatus("toast.copied")
  }

  onCopyFailed(reason) {
    UI.toast(I18n.t("toast.copyFailed"))
    setStatus("toast.copyFailed")
  }

  downloadResult() {
    if (_lastResult.count == 0) {
      setStatus("status.inputEmpty")
      return
    }
    var name = "style.css"
    if (_fileName.endsWith(".css")) name = _fileName
    Download.saveText(name, _lastResult, "text/css;charset=utf-8")
    UI.toast(I18n.t("toast.downloaded"))
    setStatus("toast.downloaded")
  }

  openPolicies() {
    Location.open("https://search3958.github.io/policies/")
  }

  openSupport() {
    Location.open("https://search3958.github.io/support/")
  }
}
