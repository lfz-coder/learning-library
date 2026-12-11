from fnmatch import fnmatchcase
from functools import cache
from urllib.parse import urlsplit


def matches_path(url, pattern):
    """Match URL paths by segment. ** also matches zero directories."""
    path = urlsplit(url).path.strip("/").split("/")
    # Older source records used this default for HTML, including clean document URLs.
    if pattern == "**/*.html" and ("." not in path[-1] or urlsplit(url).path.endswith("/")):
        return True
    parts = pattern.strip().strip("/").split("/")

    @cache
    def match(i, j):
        if j == len(parts):
            return i == len(path)
        if parts[j] == "**":
            return match(i,j+1) or (i < len(path) and match(i+1,j))
        return i < len(path) and fnmatchcase(path[i],parts[j]) and match(i+1,j+1)

    return match(0,0)
