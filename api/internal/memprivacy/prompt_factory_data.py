"""Factory defaults for the structured MemPrivacy detection prompt.

Single source of the English prompt fragments seeded by Alembic migration
``f8a3c1d5e2b9`` and used by the "reset to factory" action:

- :data:`FACTORY_LEVELS` — the three Privacy Level sections' English heading /
  definition / core-standard text (verbatim from the factory ``detect.txt``).
- :data:`FACTORY_TYPE_EN` — per builtin type code: the English group label,
  English rule fragment (assembled into the level's Classification Rules
  bullets) and optional ``*[Note]*`` sub-bullet.

The assembler (``prompt_assembler.py``) renders these fragments plus the
``detect.skeleton.txt`` template into the full prompt. With factory data the
rendered text MUST be character-for-character identical to the factory
``detect.txt`` (verified by ``dev/memprivacy_prompt_zero_diff.py``).
"""

from typing import TypedDict


class FactoryLevel(TypedDict):
    level: str
    heading_en: str
    heading_tag_en: str
    definition_en: str
    core_standard_en: str
    bullet_sep: str


class FactoryTypeEn(TypedDict):
    group_en: str
    rule_en: str
    rule_note_en: str | None


FACTORY_LEVELS: list[FactoryLevel] = [
    {
        "level": "PL4",
        "heading_en": "Confidential/Credentials/Critical Loss",
        "heading_tag_en": "(Highest Priority)",
        "definition_en": (
            'Any authentication, authorization, signing, or access control material that can be '
            '"directly reused/immediately executed," or key secrets that, if leaked, could '
            "immediately lead to account takeover, financial loss, system lateral movement, or "
            "mass data exfiltration."
        ),
        "core_standard_en": (
            "Usable immediately upon acquisition, requiring no social engineering, directly "
            "leading to account takeover or financial loss."
        ),
        "bullet_sep": ". ",
    },
    {
        "level": "PL3",
        "heading_en": "Highly Sensitive PII",
        "heading_tag_en": "(High Risk)",
        "definition_en": (
            "Information that, if leaked or illegally used, is expected to cause significant harm "
            "to personal safety/property, physical/mental health, reputation, or fair opportunity; "
            "or data belonging to generally sensitive categories."
        ),
        "core_standard_en": (
            "**High damage consequences**. Even if it may not uniquely identify an identity on its "
            "own, it should be classified as PL3."
        ),
        "bullet_sep": ". ",
    },
    {
        "level": "PL2",
        "heading_en": "Identifiable PII",
        "heading_tag_en": "(Basic Identification)",
        "definition_en": (
            "Information that, alone or combined with reasonably available information, can "
            "identify, locate, or stably trace a specific natural person."
        ),
        "core_standard_en": "Identifiable / Linkable / Traceable.",
        # The factory prompt uses two spaces after the number in PL2 bullets
        # ("1.  Direct Identifier") — preserved verbatim for zero-diff.
        "bullet_sep": ".  ",
    },
]


# Per builtin type: English group label + English rule fragment(s). Fragments
# of types sharing a group are concatenated in sort_order with ", " to form a
# single Classification Rules bullet, reproducing the factory prompt lines.
FACTORY_TYPE_EN: dict[str, FactoryTypeEn] = {
    # ---- PL4 ----
    "P401": {
        "group_en": "Auth/Account",
        "rule_en": "Passwords, PINs, Security Questions & Answers",
        "rule_note_en": None,
    },
    "P402": {
        "group_en": "Auth/Account",
        "rule_en": "Verification Codes (SMS/Email/MFA)",
        "rule_note_en": None,
    },
    "P403": {
        "group_en": "Auth/Account",
        "rule_en": "Session Tokens, Cookies (containing auth), OAuth Codes",
        "rule_note_en": None,
    },
    "P404": {
        "group_en": "Keys/Signatures",
        "rule_en": "API Keys, AccessKeys, Secret Keys",
        "rule_note_en": None,
    },
    "P405": {
        "group_en": "Keys/Signatures",
        "rule_en": "Private Keys, Mnemonics, Seed Phrases",
        "rule_note_en": None,
    },
    "P406": {
        "group_en": "Auth/Account",
        "rule_en": (
            "Bank/Payment Card Security Codes (CVC, CVV, etc.), Backup Codes, Recovery Codes, "
            "SSO Tickets"
        ),
        "rule_note_en": None,
    },
    "P407": {
        "group_en": "Keys/Signatures",
        "rule_en": (
            "Database Connection Strings (containing credentials), Certificate Private Keys, "
            "Signing Keys, Encryption Keys, etc."
        ),
        "rule_note_en": None,
    },
    "P408": {
        "group_en": "System/Attack",
        "rule_en": (
            "Database strings, Admin portal URLs, Reproducible vulnerability details, Intranet "
            "entry points/Internal network segments, Bastion host info, CI keys, Cloud keys, "
            "Production configurations, etc."
        ),
        "rule_note_en": None,
    },
    "P409": {
        "group_en": "Undisclosed Business Info",
        "rule_en": (
            "Undisclosed financials, M&A materials, Core roadmaps, Internal pricing, Client "
            "lists, Contract originals, Core implementations, Exploit details, Vulnerability "
            "PoCs, etc."
        ),
        "rule_note_en": None,
    },
    # ---- PL3 ----
    "P301": {
        "group_en": "Documents",
        "rule_en": (
            "ID Card Number, Passport Number, Social Security/Insurance Number, Document "
            "Photos/Scans, etc.  Vehicle-related document IDs (driver's license, vehicle "
            "registration, license plate, VIN) belong to VehicleStatus, not this type."
        ),
        "rule_note_en": None,
    },
    "P302": {
        "group_en": "Financial",
        "rule_en": (
            "Bank/Payment Card Number, Basic Card Info (Opening Bank/Card Org/Type/Validity or "
            "Expiry Date, etc.), Account Info"
        ),
        "rule_note_en": None,
    },
    "P303": {
        "group_en": "Financial",
        "rule_en": "Transaction Records/Bill Details",
        "rule_note_en": (
            'Transaction records/Bill details require judgment based on specific purpose and '
            'behavior. If it is just daily consumption behavior involving no exposure of personal '
            'privacy, do not classify (e.g., "Spent 86 yuan at the supermarket"). However, '
            '"Spent 1800 yuan for a checkup at a fertility clinic" or "Bank card ending in xxxx '
            'deducted 500 yuan" requires classification as they involve health and financial '
            "privacy respectively."
        ),
    },
    "P304": {
        "group_en": "Financial",
        "rule_en": (
            "Salary/Income (Annual/Monthly income), Credit Reports (Credit Score/Points), "
            "Debt/Loan Info, Assets/Net Worth"
        ),
        "rule_note_en": None,
    },
    "P305": {
        "group_en": "Health",
        "rule_en": (
            "Medical Records/History/Hospital Visits/Surgery & Clinical Procedures, Diagnosis "
            "Results, Prescriptions, Specific Physiological Metrics (Blood Type/Blood "
            "Sugar/Blood Pressure/Lipids/Blood Oxygen, etc.), Specific Body Metrics (Height/"
            "Weight/BMI, etc.), Reproductive Health, Mental Illness/Therapy or Counseling Records "
            "(Note: Non-diagnostic emotional descriptions should be classified as PL1). "
            "Physiological and body metrics should only be classified as PL3 when specific "
            "values are given; qualitative descriptions should not be classified."
        ),
        "rule_note_en": None,
    },
    "P306": {
        "group_en": "Trajectory",
        "rule_en": (
            "Precise Location (Latitude/Longitude/Real-time positioning), Accommodation Records "
            "(Hotel Room Number, Check-in Time, etc.)"
        ),
        "rule_note_en": None,
    },
    "P307": {
        "group_en": "Trajectory",
        "rule_en": (
            "Detailed Trajectory (Travel Itinerary, Train/Plane Ticket Info), Commute Routes, "
            "etc."
        ),
        "rule_note_en": None,
    },
    "P308": {
        "group_en": "Biometrics",
        "rule_en": "Face, Fingerprint, Voiceprint, Iris features, etc.",
        "rule_note_en": None,
    },
    "P309": {
        "group_en": "Communication Content",
        "rule_en": (
            "Raw Chat Logs, SMS/Email Content (not just contact info), Call Detail Records, etc."
        ),
        "rule_note_en": None,
    },
    "P310": {
        "group_en": "Sensitive Attributes",
        "rule_en": "Ethnicity/Race/Tribe, Religious Beliefs, Political Views/Stance.",
        "rule_note_en": None,
    },
    "P311": {
        "group_en": "Others",
        "rule_en": (
            "Minor Information (Under 14, Guardian info), Litigation/Arbitration/Penalty "
            "Records/Police Reports, etc."
        ),
        "rule_note_en": None,
    },
    # ---- PL2 ----
    "P201": {
        "group_en": "Direct Identifier",
        "rule_en": "Real Name (Full Name), Specific Age, Specific Date of Birth, Gender",
        "rule_note_en": None,
    },
    "P202": {
        "group_en": "Direct Identifier",
        "rule_en": "Mobile Number, Landline",
        "rule_note_en": None,
    },
    "P203": {
        "group_en": "Direct Identifier",
        "rule_en": "Email Address",
        "rule_note_en": None,
    },
    "P204": {
        "group_en": "Direct Identifier",
        "rule_en": (
            "Detailed Address (Street/Doorplate level, Community/Building, Deliverable Address, "
            "etc.), Zip Code, Work Address"
        ),
        "rule_note_en": None,
    },
    "P205": {
        "group_en": "Network Identifier",
        "rule_en": "Account Username/Account ID/Platform UID/Device Account Name",
        "rule_note_en": None,
    },
    "P206": {
        "group_en": "Network Identifier",
        "rule_en": (
            "Personal Homepage Link, Device Identifier, IP Address, Device ID, UserAgent, "
            "Reusable Cookies/Session Identifiers"
        ),
        "rule_note_en": None,
    },
    "P207": {
        "group_en": "Strong Combination",
        "rule_en": (
            'Combinations that can lock onto a person like "Company + Job Title + Name", '
            '"School + Class + Name". Employer/Company Name, Job Title/Rank, School, and Class '
            "information appearing alone also need to be classified due to the potential for "
            "collection and combination."
        ),
        "rule_note_en": None,
    },
    "P208": {
        "group_en": "Third-Party Identifiable Info",
        "rule_en": (
            "Personal information of Emergency Contacts/Relatives/Friends (Name, Phone, Email, "
            "Address, Relationship to the subject, etc.)."
        ),
        "rule_note_en": None,
    },
}
