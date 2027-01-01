"""Local checks for accidental pastes. They do not guarantee anonymisation."""
import re
import unicodedata

# Don't join a standalone date or sample receipt number to a nearby amount.
_DOCUMENT_REF = re.compile(
    r"(?<![a-z0-9])(?:20\d{2}-\d{2}-\d{2}|(?:BK|RL)-\d{4}(?:-\d{2})?)(?![a-z0-9-])",
    re.IGNORECASE,
)
_SENSITIVE = re.compile(
    r"@|(?:\d[\s().+\-]*){10}|身份证|护照|银行卡|手机号|电话|座机|密钥|密码|口令|私钥|令牌"
    r"|(?<![a-z0-9])[egpsd][a-z0-9]\d{7}(?![a-z0-9])"
    r"|api[\s_-]*key|authorization|bearer|password|secret|token"
    r"|(?<![a-z0-9])sk[-_][a-z0-9]|gh[pousr]_|github[_-]pat[_-]|AKIA[A-Z0-9]|BEGIN [A-Z ]*PRIVATE KEY",
    re.IGNORECASE,
)


def normalize(question):
    return "".join(c for c in unicodedata.normalize("NFKC", question)
                   if unicodedata.category(c) != "Cf")


def sensitive_input(text):
    return bool(_SENSITIVE.search(_DOCUMENT_REF.sub("#", normalize(text))))
