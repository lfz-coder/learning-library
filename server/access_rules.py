"""Access, session and placeholder rules shared by static HTML and browser probes."""
from __future__ import annotations

import re
from urllib.parse import parse_qsl, urlsplit


_AUTH_PATH = re.compile(r"/(?:login|log-in|sign[-_]?in|passport|captcha|verify|challenge)(?:\.[\w-]+)?/?$", re.I)
_SESSION_ACTION = r"(?:log[-_]?out|sign[-_]?out|register|sign[-_]?up)"
_SESSION_PATH = re.compile(r"/" + _SESSION_ACTION + r"(?:\.[\w-]+)?/?$", re.I)
_AUTH_TEXT = re.compile(
    r"^(?:请先登录|请登录后|(?:点击|立即)?登录后(?:可|才能|即可)?(?:继续|查看|阅读|展开)|扫码登录|登录以继续|请登录以|"
    r"请输入验证码|验证码(?:验证)?$|滑动验证|安全验证|人机验证|访问验证|请完成(?:安全|滑动|人机)?验证|"
    r"(?:sign|log) in to (?:continue|read|view)|please (?:log in|sign in)|captcha\b|"
    r"just a moment|checking your browser|verify (?:that )?you are human|enable javascript and cookies|"
    r"请(?:按住|拖动|滑动)滑块|请完成拼图|访问过于频繁.{0,20}验证)",
    re.I,
)
_DENIED_LABEL = re.compile(
    r"(?:(?:error\s*)?(?:401\s+unauthorized|403\s+forbidden|404\s+not found|429\s+too many requests|"
    r"521\s+(?:web server is down|server error))|access denied|request blocked|访问被拒绝|请求被拦截)"
    r"(?:\s*[-|·:]\s*(?:waf|cloudflare|nginx))?[.!。！]*", re.I,
)
_DENIED_DETAILS = re.compile(
    r"^(?:you (?:do not|don't) have permission to access\b|the requested (?:url|resource) was not found\b|"
    r"sorry,? you have been blocked\b|您(?:没有|无)权限访问|当前请求已被拦截|页面不存在(?:[。！]|$))", re.I,
)
READ_GATE_PATTERN = (
    r"(?:^|[\s。.!！])(?:(?:请先|请|点击|立即)?登\s*[录陆]\s*(?:后|[，,]?\s*以)\s*(?:可|即可|才能)?\s*"
    r"(?:(?:继续\s*)?阅读(?:本文|本篇文章)?|(?:继续|查看|阅读|展开|解锁)\s*(?:阅读|查看|浏览)?\s*"
    r"(?:全文|(?:此|本篇)文章|完整(?:内容|文章|正文)|剩余\s*(?:\d{1,3}\s*[%％]\s*)?(?:的\s*)?(?:内容|正文|部分)|全部内容))"
    r"|(?:sign|log) in to (?:continue reading|read(?: the full (?:article|post))?)"
    r"|subscribe to (?:continue reading|read the full (?:article|post))"
    r"|(?:订阅|开通\s*VIP|成为会员)\s*(?:后)?(?:可|即可)?(?:阅读|查看|解锁)(?:全文|完整内容))(?=$|[\s。.!！])"
)
READ_GATE = re.compile(READ_GATE_PATTERN, re.I)
GATE_HINT_PATTERN = r"登(?:\s*[录陆]|\s*$)|订阅|开通|成为会员|\b(?:sign|log|subscribe)\b"
_AUTH_LABELS = frozenset({
    "登录", "请登录", "请先登录", "点击登录", "立即登录", "扫码登录", "账号登录", "帐号登录", "用户登录", "短信登录", "验证码登录",
    "log in", "login", "sign in", "sign-in",
})
_VERIFICATION_LABELS = frozenset({
    "安全验证", "人机验证", "访问验证", "滑动验证", "验证码", "verify you are human",
    "verify that you are human", "just a moment", "checking your browser",
})
_DISMISS_LABEL = re.compile(r"^(?:关闭|取消|close|dismiss|[×✕])\s*", re.I)
_PASSWORDLESS_ACTION = re.compile(
    r"^(?:请?(?:使用)?(?:微信|手机|支付宝)?扫码(?:继续|登录)|(?:获取|发送)短信验证码|"
    r"(?:sign in|log in|continue) with (?:google|github|apple|microsoft|email|phone)\b)", re.I,
)
LOADING_PATTERN = (
    r"^(?:loading|pleasewait|加载中|正在加载中?|正在获取|请稍候|正在跳转|(?:正文|内容|页面)(?:正在)?加载中|"
    r"(?:正在|重新)?(?:检查|验证)(?:阅读|访问)权限|checking(?:your)?(?:access|permissions))"
    r"(?:正文|内容|页面)?[.…!！]*$"
)
INVISIBLE_PATTERN = r"[\u200b-\u200f\u2060\ufeff\u00ad]"
_INVISIBLE = re.compile(INVISIBLE_PATTERN)


def visible_text(text: str) -> str:
    return _INVISIBLE.sub("", text).strip()


def is_auth_dialog(text: str) -> bool:
    text = _DISMISS_LABEL.sub("", visible_text(text), count=1)
    return text.lower() in _AUTH_LABELS or bool(
        _AUTH_TEXT.match(text) or READ_GATE.search(text) or _PASSWORDLESS_ACTION.match(text)
    )


def is_denial_page(title: str, heading: str, text: str, has_content: bool) -> bool:
    """Some gateways return an error document with a successful HTTP status."""
    title_matches = _DENIED_LABEL.fullmatch(title.strip())
    heading_matches = _DENIED_LABEL.fullmatch(heading.strip())
    if not (title_matches or heading_matches):
        return False
    if not has_content:
        return True
    # Keep articles explaining an HTTP error readable.
    text = visible_text(text)
    return bool(_DENIED_LABEL.fullmatch(text) or _DENIED_DETAILS.match(text)
                or text.lower() in {"waf", "nginx", "cloudflare"})


def _auth_route(address) -> bool:
    auth_host = (address.hostname or "").split(".")[0] in {"passport", "login", "signin"}
    # Hash routers use #/login or #!/login. A plain #login can be a tutorial anchor.
    route = address.fragment.removeprefix("!").partition("?")[0]
    return bool(auth_host or _AUTH_PATH.search(address.path) or (route.startswith("/") and _AUTH_PATH.search(route)))


def is_session_action(url: str) -> bool:
    """A catalog link can change the signed-in session just by following it."""
    address = urlsplit(url)
    if _auth_route(address) or _SESSION_PATH.search(address.path):
        return True
    return any(key.lower() in {"action", "do"} and re.fullmatch(_SESSION_ACTION, value, re.I)
               for key, value in parse_qsl(address.query))


def is_auth_wall(url: str, title: str, text: str, controls: bool, has_content: bool,
                 dialog: str = "", *, heading: str = "", has_form: bool = False) -> bool:
    if controls or _auth_route(urlsplit(url)):
        return True
    text = visible_text(text)
    if is_auth_dialog(dialog):
        return True
    if text.lower() in _AUTH_LABELS or READ_GATE.search(text):
        return True
    labels = (visible_text(heading).lower(), visible_text(title).lower())
    if any(label.rstrip(" .…!！") in _VERIFICATION_LABELS for label in labels):
        return True
    login_label = any(re.split(r"\s+[-|·–—]\s+", label, maxsplit=1)[0] in _AUTH_LABELS for label in labels)
    if login_label and (has_form or not has_content or _PASSWORDLESS_ACTION.match(text)):
        return True
    if (not has_content or labels[0] == "welcome back") and _PASSWORDLESS_ACTION.match(text):
        return True
    if has_content and len(text) > 120:
        return False
    return bool(_AUTH_TEXT.match(title.strip()) or _AUTH_TEXT.match(text))
