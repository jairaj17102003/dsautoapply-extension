
/**
 * DsAutoapply Apply with Autofill — content script.
 *
 * Runs only on the ATS domains listed in manifest.json's content_scripts
 * (a small starter allowlist, not <all_urls>). Scans the page for form
 * fields — including ones that render later via JS (SPA/multi-step ATS
 * forms) — and fills them from the candidate's profile/resume data.
 * Never auto-submits; the user always clicks submit themselves.
 */
(function () {
  if (window.__dsautoapplyAutofillInjected) return;
  window.__dsautoapplyAutofillInjected = true;

  // Brand shown in the on-page panel — read from THIS extension's own
  // manifest short_name ("DsAutoapply Autofill"), so a renamed build needs
  // no code change. Bubble initials come from the first word's capitals
  // ("DsAutoapply" -> "DA").
  const BRAND_NAME = chrome.runtime.getManifest?.().short_name || "DsAutoapply Autofill";
  const BRAND_INITIALS = (BRAND_NAME.split(" ")[0].match(/[A-Z]/g) || ["D", "A"]).slice(0, 2).join("");

  // Confirmed real (Ashby's RevenueCat application): a GDPR consent
  // checkbox's real label ("I acknowledge the GDPR Candidate Privacy
  // Notice") sits in the same container as the entire multi-thousand-word
  // privacy notice body text that follows it, and label-resolution walked
  // up to a container that swept up both — producing a "question" that was
  // the whole legal document. That flooded the sidebar with an unreadable
  // wall of text, AND (since the notice happens to use the word
  // "disability" in an unrelated clause) got the field misclassified as a
  // disability question by simple substring matching. A real screening
  // question is never this long — even the longest legitimate one seen so
  // far (a multi-sentence interview-recording consent notice) is well
  // under 500 characters — so anything past this is almost certainly an
  // over-broad label capture, not a real question, and is rejected the
  // same way a too-SHORT label already is everywhere in this file.
  const MAX_QUESTION_LABEL_LENGTH = 800;

  const FIELD_MATCHERS = [
    // Optional salutation ("Mr"/"Mrs"/"Ms"/"Mx"/"Dr") — a plain identity
    // field some ATS forms ask for right next to the name fields, not an
    // EEO/voluntary-disclosure category. Checked before firstName/lastName
    // since it's usually the field right before them on the page, though
    // matcher order doesn't actually matter here (the patterns don't overlap).
    { key: "prefix", patterns: ["prefix", "salutation", "honorific"] },
    // Confirmed real (Mattel/SmartRecruiters signature block): "First and
    // Last Name:" matched "last name" and got ONLY the surname — it's the
    // fullName field (see its patterns below).
    // Before first/last name — and see fillField: with no middle name on
    // file it's left empty, never sent to the AI.
    { key: "middleName", patterns: ["middle name", "middlename", "middle initial", "middle names"] },
    { key: "firstName", patterns: ["first name", "firstname", "given name", "preferred name"], excludePatterns: ["first and last name"] },
    { key: "lastName", patterns: ["last name", "lastname", "surname", "family name"], excludePatterns: ["first and last name"] },
    { key: "email", patterns: ["email"] },
    // Confirmed real (a BrassRing "Create Profile" candidate portal): a
    // bare "Username" field under its own "Security Information" section,
    // asking the candidate to set up a login for THAT site — distinct from
    // both the candidate's regular contact email (above) and their Candidate
    // portal login. Excluded from platform-specific "___ username" fields
    // (GitHub/LinkedIn/etc.), which mean something else entirely.
    {
      key: "accountUsername",
      patterns: ["username", "user name", "user id", "login id", "account username", "create a username", "choose a username"],
      excludePatterns: ["github username", "linkedin username", "twitter username", "slack username"],
    },
    // Checked before "phone" below — "Phone Device Type" contains the bare
    // word "phone" too. See isPhoneDeviceTypeQuestion for the combobox path.
    { key: "phoneDeviceType", patterns: ["phone device type", "phone type", "type of phone"] },
    {
      key: "phone",
      patterns: ["phone", "mobile", "contact number"],
      // Confirmed real bug: bare "phone" also matched "Country Phone
      // Code" and "Phone Extension" — completely different fields — and
      // filled all three with the raw phone digits. Neither is something
      // we have real data for (no stored calling code, no extension), so
      // excluded rather than guessed.
      excludePatterns: ["phone code", "country code", "extension", "device type", "phone type", "type of phone"],
    },
    // Structured address sub-fields — checked BEFORE the generic "location"
    // fallback below. The old bare "address"/"city" patterns lived under a
    // single "location" key mapped to one flat profile.address string
    // ("Hyderabad"), which would have dumped the same value into every
    // address-shaped field on a multi-field form (Address Line 1, Address
    // Line 2, City, State, Postal Code all getting the same value). Now
    // sourced from Candidate's own dedicated addressStreet/addressCity/
    // addressState/addressPostalCode/addressCountry fields instead, one real
    // sub-field per real sub-field — profile.address itself is untouched and
    // still used for the generic "location" fallback below (see
    // Candidate.model.js's comment on why these are additive, not merged).
    // A single "Home Address" box (confirmed real, Lever/Magna Legal) wants
    // the whole address, not just the street — with no street on file it
    // was left empty though city/state/zip/country were all stored. See
    // valueForKey("fullAddress") for the separate-City/ZIP-fields case.
    {
      key: "fullAddress",
      patterns: ["home address", "mailing address", "residential address", "current address", "permanent address", "full address"],
    },
    // Bare "Address" / name="AddressLine1": confirmed real (NYU Langone's
    // SilkRoad form) — matched none of the multi-word patterns and stayed
    // empty. Guarded: never an email/web/IP address or line 2, and only as a
    // short label ("address" is in RISKY_SHORT_WORD_PATTERNS).
    {
      key: "addressStreet",
      // "street number", "street name", "p o box": confirmed real (Ford's
      // Oracle Recruiting "Street Number and Name or P.O. Box").
      patterns: ["street address", "address line 1", "address line1", "addressline1", "address1", "street number", "street name", "p o box", "address"],
      // City/ZIP/state/country too — confirmed real, serious (Analog
      // Devices' Workday): every address field's id starts "address--"
      // ("address--city", "address--postalCode"), so bare "address" matched
      // them all and City + Postal Code got the street ("123 Main St").
      excludePatterns: [
        "email", "e mail", "web", "website", "ip", "url", "address line 2", "address line2", "addressline2", "address2", "line 2",
        "address line 3", "address line3", "addressline3", "address3", "line 3",
        "city", "town", "postal", "postalcode", "postal code", "zip", "zipcode", "zip code", "postcode",
        "state", "province", "region", "county", "country", "countryregion",
      ],
    },
    { key: "addressCity", patterns: ["city"] },
    { key: "addressState", patterns: ["state/province", "state / province", "province", "state"] },
    // Bare "zip"/"postal" too: confirmed real (University of Phoenix's
    // Avature form), the field is labeled just "Zip*" and matched none of
    // the two-word patterns, so it stayed empty despite a saved postal code.
    { key: "addressPostalCode", patterns: ["postal code", "zip code", "zipcode", "postcode", "zip", "postal"] },
    {
      key: "addressCountry",
      patterns: ["country"],
      // "Country Phone Code"/"Country Code" belong to the phone dial-code
      // selector, not an address; "Country of Citizenship" is a distinct,
      // more sensitive legal-status question. Confirmed real (Nelnet's
      // Workday form): "Are you eligible to work in the country for which
      // you are applying?" is a plain work-authorization Yes/No question
      // that happens to contain the bare word "country" too — without this
      // exclusion, classify() (which runs before fillScreeningSelect ever
      // gets a look at the field) claimed it as an addressCountry field and
      // tried to match the candidate's actual country name against a
      // Yes/No-only option list, instead of ever reaching the real
      // workAuthorized logic (see RADIO_MATCHERS' matching "eligible to
      // work" pattern). Confirmed real again (Builtin/Zscaler's form):
      // "Do you have the legal right to work in the country..." and "...
      // additional right to work support for the country..." both hit the
      // exact same collision with their own phrasing. None of these should
      // get the candidate's addressCountry value.
      // Broadened further per the same collision class: any work-
      // authorization/visa-sponsorship phrasing that happens to mention
      // "country" (very common ATS phrasing, e.g. "...work in the country
      // where this position is based" or "...require a visa for the
      // country you're applying to") belongs to workAuthorized/
      // visaSponsorshipNeeded, never to the address country field.
      excludePatterns: [
        "phone code",
        "country code",
        "citizenship",
        "eligible to work",
        "legal right to work",
        "work permit",
        "permitted to work",
        "authorization to work",
        "authorisation to work",
        "authorised to work",
        "eligibility to work",
        "sponsorship",
        "visa",
      ],
    },
    // Distinct from addressCountry above — a legal-status question ("are
    // you a citizen of...", "country of citizenship"), not a residence
    // question. addressCountry explicitly excludes "citizenship" so the two
    // never fight over the same field.
    { key: "citizenshipCountry", patterns: ["citizenship", "country of citizenship", "citizen of"] },
    // Free text on the profile — matched against however a given ATS
    // phrases it, same pattern-list approach as everything else here.
    // Confirmed real (Akina/CATS): a bare "Salary" label — no "expected"/
    // "desired" qualifier — fell through to the generic AI-fallback path,
    // which drops any label under 10 characters as likely noise ("Salary"
    // is 6), so a candidate's real, already-stored expectedSalary never got
    // used even though it existed. excludePatterns keeps this off a
    // "Current Salary"/"Current Compensation" field, which asks what they
    // make NOW, a different question from what they want.
    {
      key: "expectedSalary",
      // "expected/desired compensation", "salary/compensation requirements":
      // confirmed real (Bose's Workday "What is your expected compensation?")
      // — unmatched, it went to the AI, which guessed 80000 instead of the
      // saved 100000.
      patterns: ["expected salary", "desired salary", "salary expectation", "salary expectations", "compensation expectation", "compensation expectations", "expected compensation", "desired compensation", "compensation requirements", "salary requirements", "salary"],
      excludePatterns: ["current salary", "current compensation"],
    },
    // Deliberately NOT matching "available to start"/"date available" —
    // isStartDateQuestion already owns that phrasing for the "suggest
    // today's date" default, and some ATS forms genuinely want a DATE
    // there, not a notice-period phrase like "2 weeks". Scoped to
    // unambiguous "notice period" wording only, to avoid fighting over
    // the same field.
    { key: "noticePeriod", patterns: ["notice period", "notice required"] },
    // "Where are you currently located?" — city and country side by side
    // (see valueForKey), checked before the bare "location" below.
    { key: "currentLocation", patterns: ["currently located", "where are you located", "where are you based", "current location"] },
    { key: "location", patterns: ["location"] },
    { key: "linkedin", patterns: ["linkedin"] },
    { key: "portfolio", patterns: ["portfolio", "website", "personal site"] },
    // "role title": confirmed real (Lever, Magna Legal's Employment History).
    { key: "currentJobTitle", patterns: ["current title", "job title", "current role", "role title"] },
    // Confirmed real (Builtin/Zscaler): a standalone "Current Company*"
    // screening field, distinct from the repeated Work Experience section's
    // own per-entry "company" field (EXPERIENCE_FIELD_MATCHERS, a different
    // matcher list entirely) — see currentExperienceEntry() for where the
    // value comes from.
    { key: "currentCompany", patterns: ["current company", "current employer", "present employer", "presently employed at"] },
    // Confirmed real (Wellfound's "Years of experience" dropdown): computed
    // ONCE server-side from Candidate.experience whenever it's saved (see
    // Backend's experienceCalculator.util.js) — deliberately not left for
    // the AI-answering pass to re-derive from the resume on every single
    // application, which is exactly what the "AI-answered ... reviewed"
    // result this replaces was doing every time before.
    // Confirmed real (Mattel/SmartRecruiters): "What is your experience
    // level WITH Apache Airflow or Google Cloud Composer...?" matched
    // "experience level" and got the candidate's TOTAL career years ("7"),
    // which fits none of its options. A question about a specific tool or
    // skill isn't asking for total experience — leave those to the AI pass,
    // which sees the real options.
    {
      key: "totalExperience",
      patterns: ["years of experience", "years experience", "experience level"],
      excludePatterns: ["experience level with", "experience with", "years of experience with", "years of experience using", "experience level in"],
    },
    { key: "dateOfBirth", patterns: ["date of birth", "birth date", "dob"] },
    { key: "skills", patterns: ["skills", "key skills", "skill set"] },
    // Confirmed real (Johns Hopkins APL's iCIMS form): a bare single text
    // field labeled just "Certifications" — a summary field, not a
    // repeated-entry section (that shape is handled separately by
    // CERTIFICATION_FIELD_MATCHERS/fillCertifications). Plural listed
    // explicitly, not left to a "certification" substring, since
    // matchesWholeWord requires a boundary right after the pattern and
    // "certification" flowing into "s" isn't one (same class of gap fixed
    // for "transcript"/"transcripts").
    { key: "certifications", patterns: ["certifications", "certification"] },
    { key: "coverLetter", patterns: ["cover letter", "covering letter", "motivation letter"] },
    // Confirmed real (a BrassRing portal): a REQUIRED "paste your resume as
    // plain text" textarea sitting right alongside the file-upload field,
    // not a substitute for it — some ATS platforms want the raw text
    // indexed/searchable server-side in addition to the actual file.
    { key: "resumeText", patterns: ["paste your resume", "copy & paste", "copy and paste"] },
    // Confirmed real (Wellfound's application modal): "Set a Password"/
    // "Confirm Password" fields that aren't real <input type="password">
    // elements at all — fillField's dedicated type="password" branch (see
    // its own comment) never even sees them, so classify() needs its own
    // fallback for whatever type they actually are. Same accountPassword
    // key/value as that branch; fillStructuredField-style dedicated
    // handling below keeps the raw password out of the sidebar's detail
    // text the same way that branch does.
    // "password" as a whole word already catches every real-world phrasing
    // that contains it ("Confirm Password", "Re-enter Password", "Set a
    // Password", "Password Verification", ...) — passcode/passphrase are
    // the only genuinely distinct synonyms actually worth listing
    // separately. Deliberately NOT matching bare "pin"/"code"/"secret" —
    // those show up for things this file has no business touching (SMS
    // verification codes, security questions), unlike password, which
    // realistically never means anything else on a job application.
    { key: "accountPassword", patterns: ["password", "passcode", "passphrase"] },
    // Confirmed real (Johns Hopkins APL's iCIMS form): a page can have
    // several genuinely different file-upload fields besides the resume
    // itself — "Please upload your transcripts (unofficial is fine)" and
    // two separate "Please upload an additional document (as needed)"
    // fields all sat on the same page as the real Resume upload. None of
    // them are inside a repeated-entry section (see
    // isInsideRepeatedEntrySection), so nothing was stopping fillField's
    // file-type branch from treating every one of them as "the resume
    // slot" too — the exact same resume file got attached three extra
    // times into fields that had nothing to do with it.
    // Confirmed real via actual HTML (Johns Hopkins APL): matchesWholeWord
    // requires a word boundary right after the pattern too (\btranscript\b)
    // — the real label says "transcripts" (plural), and "t" flowing into
    // "s" is a word-to-word transition, not a boundary, so singular
    // "transcript" alone never matched it. Every plural-prone pattern here
    // now lists both forms explicitly, the same way this file always spells
    // out variants rather than relying on a stemming regex.
    { key: "otherDocument", patterns: ["transcript", "transcripts", "writing sample", "writing samples", "additional document", "additional documents", "letter of recommendation", "letters of recommendation", "recommendation letter", "recommendation letters", "reference letter", "reference letters", "references"] },
    // Deliberately NOT matching a bare "name" substring here — that wrongly
    // matched fields like "Middle Name" or "Nickname", filling them with
    // the user's full name. "full name"/"your name" are specific enough to
    // stay safe while still covering the common single-field-name case.
    // "Legal Name" — confirmed real (Ashby): a single-field name box that
    // reached "generic field not recognized".
    { key: "fullName", patterns: ["full name", "your name", "legal name", "full legal name", "first and last name"] },
  ];

  // Radio-button screening questions — matched at the GROUP level (the
  // overall question text), not per-individual-option, since "Yes"/"No"
  // alone carries no meaning without the question they're answering.
  const RADIO_MATCHERS = [
    // Confirmed real (Alten Technology USA's Greenhouse): "By selecting YES,
    // I consent to receive recruiting SMS messages from Alten Technology
    // USA at the phone number provided on my job application" — always Yes
    // (the user's rule). First, so no broader "consent" rule claims it.
    // Spelled-out phrases only: a bare "sms" substring also sits inside
    // words like "mechanisms".
    {
      key: "smsConsent",
      patterns: [
        "sms message", "sms messages", "recruiting sms", "receive sms", "via sms", "by sms", "sms notification", "sms notifications", "sms updates", "sms text",
        "text message", "text messages", "text messaging", "receive texts", "receive text",
      ],
    },
    // Confirmed real (Analog Devices' Workday): "Are you currently enrolled
    // in an accredited degree program?" went to the AI, which answered Yes
    // for a graduated candidate. Answered from education end dates instead
    // (see radioAnswerForKey) — first, so no broader "degree" rule claims it.
    {
      key: "currentlyEnrolled",
      patterns: [
        "currently enrolled",
        "currently a student",
        "currently pursuing",
        "currently attending",
        "enrolled in an accredited",
        "enrolled in a degree",
        "current student",
      ],
    },
    {
      key: "atLeast18",
      patterns: [
        "at least 18",
        "18 years of age",
        "18 years old",
        "18 or older",
        "18 years or older",
        "over the age of 18",
        "age of majority",
      ],
      // Confirmed real (Lever): "If you are under 18 years of age, do you
      // have a work permit if required by applicable state law?" contains
      // the literal substring "18 years of age" but asks a COMPLETELY
      // different, conditional question (work-permit status, only relevant
      // if under 18) — not "are you 18+". Plain substring matching would
      // false-positive here and insert an answer computed for the wrong
      // question. Excluded whenever the question is conditionally framed
      // around being UNDER 18 or mentions a work permit specifically.
      // "under the age of 18" is also excluded since it doesn't contain the
      // literal substring "under 18" but is the same negatively-framed trap.
      excludePatterns: ["under 18", "under the age of 18", "work permit"],
    },
    // Confirmed real (Nelnet's Workday form): "Are you eligible to work in
    // the country for which you are applying?" and "Upon hire, can you
    // furnish proof you are eligible to work in the country for which
    // you're applying?" both phrase this as bare "eligible to work",
    // without "legally" — neither matched any of the other patterns here,
    // so both fell through unrecognized (and one of them then got wrongly
    // hijacked by classify()'s own bare "country" addressCountry matcher —
    // see its excludePatterns for the fix on that side).
    // Confirmed real (Builtin/Zscaler's application form): "Do you have the
    // legal right to work in the country where you are applying to work?"
    // — yet another phrasing with neither "legally" nor "eligible", the
    // same gap class "eligible to work" was added to fix before.
    {
      key: "workAuthorized",
      patterns: [
        "authorized to work",
        "legally authorized",
        "work authorization",
        "legally eligible to work",
        "eligible to work",
        "legal right to work",
        "permitted to work",
        "authorization to work",
        "eligibility to work",
        "legally permitted to work",
        "authorized to be employed",
        // British spelling — confirmed real (AstraZeneca's Workday form):
        // "Are you legally authorised to work in the country(ies) in which
        // this role is based?" matched none of the "authorized" patterns
        // above, and then got claimed as a country field instead.
        "authorised to work",
        "legally authorised",
        "authorisation to work",
        "work authorisation",
        "authorised to be employed",
      ],
    },
    // Confirmed real (same form): "Do you require a work permit, visa or
    // additional right to work support for the country where you are
    // applying to work?" — "work permit" specifically, not covered by the
    // existing sponsorship-only patterns.
    {
      key: "visaSponsorshipNeeded",
      patterns: [
        "sponsorship",
        "sponsor your employment",
        "require sponsorship",
        "work permit",
        "sponsor you",
        "need sponsorship",
        "visa sponsorship",
        "require a visa",
        "need a visa",
        "sponsor an employment visa",
        "immigration sponsorship",
        // Confirmed real (Analog Devices' Workday): "Will you need to be
        // sponsored for a work visa by Analog Devices – either now or in the
        // future" matched none of the above.
        "be sponsored",
        "sponsored for a work visa",
        "sponsored for a visa",
      ],
    },
    {
      key: "willingToRelocate",
      // "open to relocate"/bare "relocate": confirmed real (Rippling, "Are
      // you open to relocate within the US?") matched none of the others.
      patterns: ["willing to relocate", "relocation", "open to relocation", "open to relocating", "able to relocate", "open to relocate", "relocate"],
    },
    // Disclosure-style questions where "No" is the answer for virtually every
    // candidate (see radioAnswerForKey) — confirmed real (3M's Workday form):
    // "Do you have a relative presently employed at or retired from 3M?" and
    // the two "Are you / have you or a household member ... employed by a
    // State government or the United States government ..." questions.
    // Deliberately placed BEFORE workedHereBefore: its bare "ever employed
    // by" pattern would otherwise claim "were you ever employed by the
    // United States government" and answer it from the candidate's company
    // history, which has nothing to do with government employment.
    // Confirmed real (Ashby): "Interview Recording Consent" — Yes, I
    // consent to be recorded / Opt out of recording. Consent is always Yes
    // here (see radioAnswerForKey); the Yes option is picked by its "Yes..."
    // wording like any other Yes/No group.
    {
      key: "consentToRecording",
      patterns: ["recording consent", "consent to be recorded", "consent to recording", "consent to the recording", "consent to being recorded"],
    },
    {
      key: "relativeEmployedHere",
      patterns: [
        "relative presently employed",
        "relative currently employed",
        "relative employed",
        "relatives employed",
        "family member employed",
        "family member who is employed",
        "related to anyone employed",
        "related to any employee",
      ],
    },
    {
      key: "governmentEmployment",
      patterns: [
        "employed by a state government",
        "employed by the united states government",
        "employed by the federal government",
        "employed by a government",
        "government official",
        "public official",
        // Confirmed real (Analog Devices' Workday): "Have you ever served as
        // an employee in the U.S. Government or on active duty in the U.S.
        // Military?" matched none of the above. Default No, like the rest.
        // (Veteran-status EEO questions are handled before this rule.)
        "u s government",
        "us government",
        "federal government",
        "government employee",
        "active duty",
        "u s military",
        "us military",
        "armed forces",
      ],
    },
    // User's rule (2026-10-22): candidates are on visas, and an active US
    // security clearance needs citizenship — "Current Active Clearance
    // Level" / "Do you hold an active security clearance?" answer No / the
    // "None" option. "Able/willing to OBTAIN one" is a different question
    // and stays with the user.
    {
      key: "activeClearance",
      patterns: ["active clearance", "active security clearance", "current security clearance", "currently hold a security clearance", "hold a security clearance", "clearance level", "security clearance", "public trust"],
      excludePatterns: ["obtain", "able to get", "eligible", "willing to", "ability to", "apply for", "be granted", "qualify for", "able to acquire", "able to receive"],
    },
    {
      key: "workedHereBefore",
      patterns: [
        "worked here before",
        "previously employed",
        "worked for this company",
        "worked at this company",
        // Confirmed real (Barclays' Workday form): "Have you previously
        // worked for this organization?" — "organization"/"employer" are
        // just as common a stand-in for "company" as the phrase itself, and
        // the bare "previously worked for/at" pair covers either wording
        // without needing to enumerate every noun a site might use.
        "worked for this organization",
        "worked at this organization",
        "previously worked for",
        "previously worked at",
        // Present tense, no "-ed" — confirmed real (RTX/Phenom): "Did you
        // previously WORK FOR RTX (including its predecessors...) in any
        // capacity?" doesn't contain "previously worked for" at all, so it
        // fell through to the generic AI-classification queue instead of
        // using the deterministic profile.experience company-name check
        // radioAnswerForKey('workedHereBefore') already does — a strictly
        // more reliable answer than hoping an LLM reasons it out from resume
        // prose.
        "previously work for",
        "previously work at",
        // "ever employed by" confirmed real via Genpact's Workday form
        // ("Were you ever employed by Genpact?") — specific enough (3
        // words, "ever" implies self-referential history) to keep
        // unconditional. The bare "employed by" / "employee of" /
        // "worked with" variants that used to sit here were REMOVED —
        // confirmed real false-positive: an Amex compliance question
        // ("...or employee of PricewaterhouseCoopers...") matched
        // "employee of" even though it has nothing to do with the company
        // being applied to. Those bare phrases are too generic to assume
        // they're about "this employer" specifically.
        "ever employed by",
        // "returning employee" is specific enough (self-referential,
        // implies rejoining THIS employer) to keep unconditional, unlike the
        // removed bare "employee of"/"former employee" phrases below.
        "returning employee",
        // "prior employee"/"former employee" (bare, unqualified) were
        // REMOVED for the identical reason — confirmed real (RTX): "Are you
        // a CURRENT or FORMER EMPLOYEE of RTX's Independent Auditor,
        // PriceWaterhouseCoopers (PwC)?" matched bare "former employee" even
        // though it's a third-party conflict-of-interest question, nothing
        // to do with the employer being applied to. Every remaining pattern
        // in this list names "this company"/"this organization"/the literal
        // employer, or "ever" — a bare "prior/former employee" never does.
      ],
    },
  ];

  // Shared matcher used everywhere RADIO_MATCHERS is consulted — a single
  // place to apply excludePatterns rather than repeating the same
  // find/some/some logic at every call site.
  // The "no clearance" choice in a clearance-level list: "None - No
  // Currently Active Clearances", "No active clearance", "N/A", "Not
  // applicable", "I do not hold a clearance". Never an "Active ..." option.
  function pickNoClearanceOption(optionTexts) {
    const real = optionTexts.filter((t) => normalize(t) && !PLACEHOLDER_OPTION_TEXT.test(normalize(t)));
    const isNone = (t) => /^(none|no)\b|\bno (currently )?active\b|\bno clearance|\bnot applicable\b|^n a$|\bdo not (hold|have)\b|\bdon t (hold|have)\b/.test(normalize(t));
    return real.find((t) => /^none\b/.test(normalize(t))) || real.find(isNone) || null;
  }

  function matchRadioQuestion(questionText) {
    const matches = (m) =>
      m.patterns.some((p) => questionText.includes(p)) &&
      !(m.excludePatterns || []).some((p) => questionText.includes(p));
    // "...authorized to work ... without (requiring) sponsorship...?" asks
    // the REVERSE of the sponsorship question — answered by
    // radioAnswerForKey("authorizedWithoutSponsorship").
    if (/\bwithout (the need for |needing |requiring |requiring the |any )?(visa |employer |employment |company )?sponsor/.test(questionText) && /\b(authori[sz]ed|eligible|legally|able|permitted|right) to work\b|\bwork authori[sz]ation\b/.test(questionText)) {
      return { key: "authorizedWithoutSponsorship", patterns: [] };
    }
    const found = RADIO_MATCHERS.find(matches);
    // Confirmed real (Seagate's SAP SuccessFactors): "Do you now or in the
    // future require sponsorship ... or any other type of work
    // authorization to work in the US?" matched workAuthorized ("work
    // authorization") first and got "Yes". A question that asks about
    // SPONSORSHIP is the sponsorship question, whatever else it mentions.
    if (found?.key === "workAuthorized" && /\bsponsor/.test(questionText)) {
      const sponsorship = RADIO_MATCHERS.find((m) => m.key === "visaSponsorshipNeeded");
      if (sponsorship && matches(sponsorship)) return sponsorship;
    }
    return found;
  }

  // Voluntary demographic self-identification questions (EEO/diversity
  // surveys — confirmed real via Ashby: age range, transgender status,
  // sexual orientation, ethnicity, veteran status). These are explicitly
  // optional and, aside from gender and disability (both handled separately
  // below, since they're actual stored — opt-in, candidate-set — fields,
  // never AI-guessed), not derivable from a resume or profile at all —
  // sensitive enough that guessing, or even sending the question to our own
  // AI classification endpoints, isn't appropriate. Never auto-filled or
  // AI-suggested — just flagged in the sidebar so the candidate knows the
  // question is there.
  const SENSITIVE_SELF_ID_PATTERNS = [
    "sexual orientation",
    "transgender",
    "which ethnicity",
    "ethnicit", // catches "ethnicity"/"ethnicities" regardless of exact phrasing
    "veteran status",
    "protected veteran",
    "diversity survey",
    "voluntary self-identification",
    "voluntary self identification",
    "current age", // Ashby's demographic age-BRACKET question ("Under 30"/"30-39"/...), distinct from the atLeast18 legal-eligibility Yes/No question
    "age range",
    "lgbtq", // covers "LGBTQ", "LGBTQ+", "LGBTQIA+" etc. without needing "transgender" wording
  ];

  // User's explicit choice: race/ethnicity auto-fills directly from the
  // candidate's stored EEO answer, same as work authorization, instead of
  // requiring a manual "Insert" click the way every OTHER category under
  // isSensitiveSelfIdQuestion still does (veteran status, sexual
  // orientation, LGBTQ, age range, diversity survey) — those still stop for
  // explicit confirmation. Same condition sensitiveSelfIdSingleValue/
  // sensitiveSelfIdFreeText already use to recognize this specific category.
  function isRaceOrEthnicityQuestion(normalizedQuestionText) {
    return (
      normalizedQuestionText.includes("ethnicit") ||
      normalizedQuestionText.includes("hispanic") ||
      normalizedQuestionText.includes("racial") ||
      matchesWholeWord(normalizedQuestionText, "race")
    );
  }

  function isSensitiveSelfIdQuestion(normalizedQuestionText) {
    // Bare "race" needs a word-boundary check (not a plain SENSITIVE_SELF_ID_
    // PATTERNS entry) to avoid matching inside "embrace"/"bracelet"/etc.
    return (
      SENSITIVE_SELF_ID_PATTERNS.some((p) => normalizedQuestionText.includes(p)) ||
      matchesWholeWord(normalizedQuestionText, "race")
    );
  }

  // Real, candidate-stated EEO answers for the categories above — still only
  // ever a review-before-insert suggestion (see every call site below),
  // never auto-filled, exactly like every other suggestion in this file.
  // "transgender"/"diversity survey"/"age range" have no distinct stored
  // field on CandidateEeoProfile, so they still fall through to a plain
  // "left for you to answer" flag with nothing to suggest — that's a real
  // gap in what's stored, not a category this deliberately withholds.
  function eeoVeteranStatusText() {
    if (eeoProfile?.veteranStatus === "yes") return "Yes";
    if (eeoProfile?.veteranStatus === "no") return "No";
    if (eeoProfile?.veteranStatus === "decline_to_answer") return "Decline to answer";
    // The user's default (2026-10-15): nothing saved -> not a protected veteran.
    return "No";
  }

  // "Are you Hispanic/Latino?" asked on its own (Yes / No / decline) —
  // confirmed real (Rippling): it was treated as the race question and
  // answered with the stored race ("Asian"), which matches no Yes/No
  // option, so it fell through to the AI and went unanswered. A question
  // that also asks about race keeps the combined race handling.
  function isHispanicYesNoQuestion(normalizedQuestionText) {
    return (
      (normalizedQuestionText.includes("hispanic") || normalizedQuestionText.includes("latino") || normalizedQuestionText.includes("latina")) &&
      !matchesWholeWord(normalizedQuestionText, "race") &&
      !normalizedQuestionText.includes("racial")
    );
  }

  // Yes/No from the stored answer; with none on file, a stored race that
  // isn't itself Hispanic/Latino (e.g. "Asian") answers No — the user's
  // explicit rule. A stored "decline" stays unanswered (sites word that
  // option too differently to pick reliably).
  function eeoHispanicYesNo() {
    if (eeoProfile?.hispanicOrLatino === "yes") return "Yes";
    if (eeoProfile?.hispanicOrLatino === "no") return "No";
    if (eeoProfile?.hispanicOrLatino) return null;
    if (eeoProfile?.race) return /hispanic|latin/i.test(eeoProfile.race) ? "Yes" : "No";
    return null;
  }

  // Race/ethnicity option for this candidate — never an AI guess (a wrong
  // pick on an EEO form is worse than a blank). The user's rule (all
  // candidates are Indian): with a saved race of Asian/Indian, or none saved,
  //   exact saved value > the one "Asian" option > among several "Asian"
  //   options the one mentioning Indian (Samsara: "South Asian (inclusive of
  //   ... Indian ...)"), else South Asian > with no "Asian" option, one
  //   mentioning Indian — never "American Indian or Alaska Native" or other
  //   Native American wordings, a different group entirely.
  // Any other saved race: exact, else a single whole-word match. null = leave
  // it for the user.
  const NATIVE_AMERICAN_INDIAN = /\b(american indian|native american|alaska native|alaskan native|indigenous|first nations|tribal)\b/;
  function pickRaceOptionText(optionTexts) {
    const n = (t) => normalize(t);
    const real = optionTexts.filter((t) => n(t) && !PLACEHOLDER_OPTION_TEXT.test(n(t)));
    const stored = n(eeoProfile?.race || "");
    const exact = stored ? real.find((t) => n(t) === stored) : null;
    if (exact) return exact;
    const isIndianCandidate = !stored || /\basian\b/.test(stored) || (/\bindian\b/.test(stored) && !NATIVE_AMERICAN_INDIAN.test(stored));
    if (!isIndianCandidate) {
      const wholeWord = real.filter((t) => containsWholeWords(n(t), stored));
      return wholeWord.length === 1 ? wholeWord[0] : null;
    }
    const mentionsIndian = (t) => /\b(asian indian|indian)\b/.test(n(t)) && !NATIVE_AMERICAN_INDIAN.test(n(t));
    const asian = real.filter((t) => /\basian\b/.test(n(t)));
    // An "Ethnicity" question that is really Hispanic yes/no — confirmed
    // real (an Oracle Recruiting form: "Please enter Ethnicity" -> Hispanic
    // or Latino / Not Hispanic or Latino / I choose not to disclose). With no
    // Asian option, answer it from eeoHispanicYesNo (No for an Indian
    // candidate).
    const notHispanic = real.find((t) => /\bnot hispanic\b/.test(n(t)));
    if (!asian.length && notHispanic) {
      const ans = eeoHispanicYesNo();
      if (ans === "No") return notHispanic;
      if (ans === "Yes") return real.find((t) => /\b(hispanic|latino)\b/.test(n(t)) && !/\bnot\b/.test(n(t))) || null;
      return null;
    }
    if (asian.length === 1) return asian[0];
    if (asian.length > 1) return asian.find(mentionsIndian) || asian.find((t) => /\bsouth asian\b/.test(n(t))) || null;
    return real.find(mentionsIndian) || null;
  }

  function isRaceOnlyQuestion(normalizedQuestionText) {
    return isRaceOrEthnicityQuestion(normalizedQuestionText) && !isHispanicYesNoQuestion(normalizedQuestionText);
  }

  function eeoHispanicOrLatinoText() {
    if (eeoProfile?.hispanicOrLatino === "yes") return "Hispanic or Latino";
    if (eeoProfile?.hispanicOrLatino === "no") return "Not Hispanic or Latino";
    return null;
  }

  // Confirmed real gap: eeoProfile.lgbtq is a genuine stored field (see
  // CandidateEeoProfile.model.js) but nothing anywhere ever read it — a
  // question like "Do you identify as part of the LGBTQIA+ community?"
  // was already correctly recognized as sensitive (via SENSITIVE_SELF_ID_
  // PATTERNS' "transgender"/new "lgbtq" patterns below) but every reader
  // function had no case for it, so it always silently fell through to
  // "left for you to answer directly" despite real, stored data existing.
  function eeoLgbtqText() {
    if (eeoProfile?.lgbtq === "yes") return "Yes";
    if (eeoProfile?.lgbtq === "no") return "No";
    if (eeoProfile?.lgbtq === "decline_to_answer") return "Decline to answer";
    return null;
  }

  // Mirrors eeoVeteranStatusText(). Every Disability reader below used to
  // read jobPreferences?.disabilityStatus, which held lowercase raw enum
  // text ("yes"/"no"/"prefer not to say") instead of the properly-cased
  // strings every other EEO helper here produces — reading straight from
  // eeoProfile.disability (same place veteranStatus lives) instead keeps
  // this consistent with eeoVeteranStatusText/eeoHispanicOrLatinoText.
  function eeoDisabilityText() {
    if (eeoProfile?.disability === "yes") return "Yes";
    if (eeoProfile?.disability === "no") return "No";
    if (eeoProfile?.disability === "decline_to_answer") return "Decline to answer";
    // The user's default (2026-10-15): nothing saved -> no disability.
    return "No";
  }

  // For free-text fields only, which can hold any combined string —
  // select/radio/checkbox/combobox widgets need a value that can actually
  // match one of their real rendered options, so they use the narrower
  // single-value/multi-value variants below instead.
  function sensitiveSelfIdFreeText(normalizedQuestionText) {
    if (!eeoProfile) return null;
    if (normalizedQuestionText.includes("veteran")) return eeoVeteranStatusText();
    if (normalizedQuestionText.includes("ethnicit") || normalizedQuestionText.includes("hispanic") || normalizedQuestionText.includes("racial") || matchesWholeWord(normalizedQuestionText, "race")) {
      return [eeoProfile.race, eeoHispanicOrLatinoText()].filter(Boolean).join(", ") || null;
    }
    if (normalizedQuestionText.includes("sexual orientation")) {
      return Array.isArray(eeoProfile.sexualOrientation) && eeoProfile.sexualOrientation.length
        ? eeoProfile.sexualOrientation.join(", ")
        : null;
    }
    if (normalizedQuestionText.includes("lgbtq") || normalizedQuestionText.includes("transgender")) return eeoLgbtqText();
    return null;
  }

  // For select/radio/single-pick combobox widgets — only returns a value
  // when it's unambiguous as a SINGLE choice (a combined "race, ethnicity"
  // string or a multi-item sexual-orientation list can't correctly become
  // one clicked option, so those cases return null here rather than
  // insert something misleadingly partial).
  function sensitiveSelfIdSingleValue(normalizedQuestionText) {
    if (!eeoProfile) return null;
    if (normalizedQuestionText.includes("veteran")) return eeoVeteranStatusText();
    // Must precede the race branch below, which also matches "hispanic".
    if (isHispanicYesNoQuestion(normalizedQuestionText)) return eeoHispanicYesNo();
    if (normalizedQuestionText.includes("ethnicit") || normalizedQuestionText.includes("hispanic") || normalizedQuestionText.includes("racial") || matchesWholeWord(normalizedQuestionText, "race")) {
      return eeoProfile.race || null;
    }
    if (normalizedQuestionText.includes("sexual orientation") && eeoProfile.sexualOrientation?.length === 1) {
      return eeoProfile.sexualOrientation[0];
    }
    if (normalizedQuestionText.includes("lgbtq") || normalizedQuestionText.includes("transgender")) return eeoLgbtqText();
    return null;
  }

  // For genuine "mark all that apply" checkbox GROUPS — the one widget
  // shape that can correctly represent more than one selected value at
  // once, so sexual orientation's full array and a combined race+ethnicity
  // pair both get a real shot at matching multiple real checkboxes.
  function sensitiveSelfIdCheckboxTargets(normalizedQuestionText, boxes) {
    if (!eeoProfile) return null;

    let wantedValues;
    if (normalizedQuestionText.includes("sexual orientation")) {
      wantedValues = Array.isArray(eeoProfile.sexualOrientation) ? eeoProfile.sexualOrientation : [];
    } else if (normalizedQuestionText.includes("veteran")) {
      const v = eeoVeteranStatusText();
      wantedValues = v ? [v] : [];
    } else if (normalizedQuestionText.includes("ethnicit") || normalizedQuestionText.includes("hispanic") || normalizedQuestionText.includes("racial") || matchesWholeWord(normalizedQuestionText, "race")) {
      // The race box via the fixed Asian/Indian rule (pickRaceOptionText);
      // the separate Hispanic/Latino answer, if any, still matched below.
      const raceText = pickRaceOptionText(boxes.map((b) => (labelForField(b) || b.value || "").trim()));
      wantedValues = [raceText, eeoHispanicOrLatinoText()].filter(Boolean);
    } else if (normalizedQuestionText.includes("lgbtq") || normalizedQuestionText.includes("transgender")) {
      const v = eeoLgbtqText();
      wantedValues = v ? [v] : [];
    } else {
      return null;
    }
    if (wantedValues.length === 0) return null;

    // Exact option first, then WHOLE-WORD containment either way — never a
    // raw substring. Confirmed real, serious (Lever): an Asian candidate got
    // "White / Caucasian" checked, because "caucasian".includes("asian") is
    // true and that option is listed before "Asian".
    const optionTextOf = (b) => normalize(labelForField(b) || b.value || "");
    const targets = [];
    for (const wanted of wantedValues) {
      const normWanted = normalize(wanted);
      // "Hispanic or Latino" vs Lever's "Hispanic, Latino, or Spanish
      // origin" — same meaning, different wording. Never for "Not Hispanic".
      const meansHispanic = /\b(hispanic|latino|latina|latinx)\b/.test(normWanted) && !/\bnot\b/.test(normWanted);
      const box =
        boxes.find((b) => optionTextOf(b) === normWanted) ||
        boxes.find((b) => {
          const optionText = optionTextOf(b);
          return optionText && (containsWholeWords(optionText, normWanted) || containsWholeWords(normWanted, optionText));
        }) ||
        (meansHispanic ? boxes.find((b) => /\b(hispanic|latino|latina|latinx)\b/.test(optionTextOf(b)) && !/\bnot\b/.test(optionTextOf(b))) : null);
      if (box && !targets.includes(box)) targets.push(box);
    }
    if (targets.length === 0) return null;

    const displayText = targets.map((b) => (labelForField(b) || b.value || "").trim()).join(", ");
    return { targets, displayText };
  }

  function isGenderIdentityQuestion(normalizedQuestionText) {
    // Confirmed real miss: "What gender do you identify with?" (Remote's
    // Greenhouse form) contains neither a literal "gender identity" nor
    // "what is your gender" phrase — "gender" and "identify" appear in the
    // sentence but not adjacent — so a fixed-phrase check silently passed
    // this question through unrecognized. This was first fixed by requiring
    // "gender" AND "identify"/"identity" together, but that missed the far
    // MORE common real-world case: a form that just labels the field plain
    // "Gender" (BambooHR, confirmed real) — no "identity" phrasing at all —
    // which also went unrecognized, with nowhere else to send it (there's
    // no generic "gender" category in the AI classifier fallback either).
    //
    // Confirmed real regression from the "identify" broadening, and the
    // reason this isn't a bare .includes("gender") check: "Do you identify
    // as part of the Lesbian, Bisexual, Gay, Transgender, Queer, Intersex,
    // and Asexual (LGBTQIA+) community?" got misrouted here too and
    // answered with the stored gender ("Male") — a completely different,
    // sensitive question that isSensitiveSelfIdQuestion already correctly
    // blocks via its "transgender" pattern, EXCEPT a plain substring check
    // for "gender" also matches the "gender" INSIDE "transgender" and steals
    // the question away before the sensitive-list check (which runs after
    // this one) ever gets a chance to catch it. matchesWholeWord requires
    // "gender" as its own word, which "transgender" does not contain — so
    // this is now simply "gender" as a standalone word, nothing more
    // specific required, which correctly covers "Gender", "gender
    // identity", "what is your gender", and "what gender do you identify
    // with" all at once, without reopening the transgender collision.
    // Confirmed real (Builtin/Zscaler's form): a bare "Sex*" field asking
    // the exact same EEO category, no "gender" wording anywhere. Excludes
    // "sex offender"/"sex offense" defensively — a background-check
    // question, not this one, if a form ever combines the two sections.
    return (
      matchesWholeWord(normalizedQuestionText, "gender") ||
      (matchesWholeWord(normalizedQuestionText, "sex") &&
        !normalizedQuestionText.includes("sex offender") &&
        !normalizedQuestionText.includes("sex offense"))
    );
  }

  // Bare "disability" (not "person with disability") — confirmed real miss:
  // "Are you a person with a disability?" normalizes to "...person with a
  // disability", which does NOT contain the literal substring "person with
  // disability" (missing article "a" breaks it). A single broad
  // "disability" pattern catches every real phrasing variant instead of
  // chasing each one.
  function isDisabilityQuestion(normalizedQuestionText) {
    // Bare "disabled" (e.g. "Do you consider yourself disabled?") doesn't
    // contain the substring "disability" at all — matched as a whole word
    // to avoid unrelated UI copy like "this field is disabled".
    return normalizedQuestionText.includes("disability") || matchesWholeWord(normalizedQuestionText, "disabled");
  }

  // Confirmed real (BambooHR): a country combobox labeled just "Country*"
  // (8 characters) never got a chance to be recognized at all — it fell to
  // the generic "queue for AI" branch in scanAndFillGenericComboboxes,
  // which requires a 10+ character label to guard against scooping up
  // noise/cosmetic buttons as if they were real questions. That guard makes
  // sense for the AI fallback (an unrecognized short label is genuinely
  // ambiguous), but a country field doesn't need AI at all — profile.
  // address.country already exists and is a direct, deterministic answer
  // regardless of how short the field's own label happens to be. Same
  // exclude list as the addressCountry FIELD_MATCHER (a plain-field
  // equivalent of this same category): "country code"/"phone code" belong
  // to a dial-code selector, not an address; "citizenship" is a distinct,
  // more sensitive legal-status question.
  // Confirmed real (3M's Workday form): "Phone Device Type" is a dropdown
  // (Business/Campus/Fax/Mobile/Mobile-Business/...) sitting right next to the
  // phone number. The bare "phone" FIELD_MATCHER used to claim it and try to
  // put the digits into it. There's no stored per-candidate value for it —
  // "Mobile" is the fixed default for every candidate.
  function isPhoneDeviceTypeQuestion(normalizedQuestionText) {
    return (
      normalizedQuestionText.includes("phone device type") ||
      normalizedQuestionText.includes("phone type") ||
      normalizedQuestionText.includes("type of phone")
    );
  }

  // "Where are you currently located?" — the candidate's own city/address,
  // answered as a review-before-insert suggestion (autocomplete pickers only
  // accept one of their own suggestions, so it's typed and matched, not set).
  function isCurrentLocationQuestion(normalizedQuestionText) {
    return (
      normalizedQuestionText.includes("currently located") ||
      normalizedQuestionText.includes("where are you located") ||
      normalizedQuestionText.includes("where are you based") ||
      normalizedQuestionText.includes("current location")
    );
  }

  // "How did you hear about us?" — answered with LinkedIn when the list
  // offers it, otherwise a careers option (see pickReferralSourceOption),
  // otherwise left alone (never a guess at some other source).
  function isReferralSourceQuestion(normalizedQuestionText) {
    // The free-text follow-up ("If you selected 'Other' for where you
    // learned about Samsara, please share additional details.") is not the
    // source question itself — confirmed real: it got "LinkedIn" typed in.
    if (/\b(if you selected|additional details|please share|please explain)\b/.test(normalizedQuestionText)) return false;
    return (
      normalizedQuestionText.includes("how did you hear") ||
      // Confirmed real (Zipline's Greenhouse form): "Tell us how you heard
      // about Zipline and this job!"
      normalizedQuestionText.includes("how you heard") ||
      normalizedQuestionText.includes("how you found") ||
      normalizedQuestionText.includes("how you learned about") ||
      normalizedQuestionText.includes("where did you hear") ||
      normalizedQuestionText.includes("how did you find out") ||
      normalizedQuestionText.includes("how did you learn about") ||
      normalizedQuestionText.includes("hear about us") ||
      normalizedQuestionText.includes("referral source") ||
      // Confirmed real (Samsara): "Where have you learned about Samsara?
      // Select all that apply." went to the AI and stayed empty.
      normalizedQuestionText.includes("learned about") ||
      normalizedQuestionText.includes("learn about us") ||
      normalizedQuestionText.includes("where have you heard") ||
      normalizedQuestionText.includes("where did you learn") ||
      // Confirmed real (Precision Solutions' iCIMS "General Source*": Job
      // Board - LinkedIn / ... / Career Site). A bare SHORT "...source"
      // label only — never a sentence that merely mentions a source.
      /^(general|applicant|candidate|lead|recruitment|recruiting|job|hiring)? ?source( channel)?$/.test(normalizedQuestionText.trim())
    );
  }

  // The user's rule (explicit): LinkedIn FIRST; only when the list has no
  // LinkedIn option, a careers option. Among several LinkedIn options
  // (Samsara: "LinkedIn Jobs" / "LinkedIn Post" / "LinkedIn InMail ..."),
  // plain "LinkedIn", then a LinkedIn jobs option, then any LinkedIn one.
  // Careers: the careers SITE ("Careers", "Career Site", "Samsara Careers
  // Site", "Company Website") before any other careers-worded option —
  // never a career fair/event/program (confirmed real, NYU Langone: "Career
  // Options Program" is not the careers site).
  function pickReferralSourceOption(optionTexts) {
    const n = (t) => normalize(t);
    const linkedIn = optionTexts.filter((t) => /\blinked ?in\b/.test(n(t)));
    if (linkedIn.length) {
      return (
        linkedIn.find((t) => /^linked ?in$/.test(n(t))) ||
        linkedIn.find((t) => /\bjobs?\b/.test(n(t))) ||
        linkedIn[0]
      );
    }
    const notCareerEvent = (t) => !/\b(fair|fairs|event|events|program|programs)\b/.test(n(t));
    const careersSite =
      optionTexts.find((t) => /^careers?( (web ?site|site|page|portal|website))?$/.test(n(t))) ||
      optionTexts.find((t) => /\bcareers? (web ?site|site|page|portal|website)\b/.test(n(t)) && notCareerEvent(t)) ||
      optionTexts.find((t) => /^(company|corporate) (career |careers )?(web ?site|site|page|website)$/.test(n(t)));
    if (careersSite) return careersSite;
    return optionTexts.find((t) => /\bcareers?\b/.test(n(t)) && notCareerEvent(t)) || null;
  }

  function isCountryQuestion(normalizedQuestionText) {
    return (
      matchesWholeWord(normalizedQuestionText, "country") &&
      !normalizedQuestionText.includes("phone code") &&
      !normalizedQuestionText.includes("country code") &&
      !normalizedQuestionText.includes("citizenship") &&
      // Confirmed real (Nelnet's Workday form, rendered as a custom
      // aria-haspopup combobox button, not a native <select>):
      // "Are you eligible to work in the country for which you are
      // applying?" contains the bare word "country" too, and this
      // function is checked BEFORE matchRadioQuestion in
      // scanAndFillGenericComboboxes — without this exclusion it always
      // won the race, offering the candidate's actual country name
      // ("India") as the answer to what's really a Yes/No
      // work-authorization question. The same exclusion already exists on
      // the FIELD_MATCHERS addressCountry entry for the native-<select>/
      // plain-input path (classify()) — this is the standalone-function
      // equivalent for the combobox path, which classify() never sees.
      // Confirmed real again (Builtin/Zscaler's form): "legal right to
      // work"/"work permit" phrasing hits the exact same collision.
      !normalizedQuestionText.includes("eligible to work") &&
      !normalizedQuestionText.includes("legal right to work") &&
      !normalizedQuestionText.includes("work permit") &&
      // Same broadening as the FIELD_MATCHERS addressCountry excludePatterns
      // above — any work-authorization/visa phrasing mentioning "country"
      // belongs to workAuthorized/visaSponsorshipNeeded, not this field.
      !normalizedQuestionText.includes("permitted to work") &&
      !normalizedQuestionText.includes("authorization to work") &&
      !normalizedQuestionText.includes("eligibility to work") &&
      !normalizedQuestionText.includes("sponsorship") &&
      !normalizedQuestionText.includes("visa") &&
      // Catch-all for this whole collision class: any question one of the
      // fixed Yes/No screening categories already owns (whatever spelling or
      // phrasing) is never a country field, even if it mentions "country".
      !matchRadioQuestion(normalizedQuestionText)
    );
  }

  // The category isCountryQuestion deliberately excludes — a legal-status
  // question ("are you a citizen of...", "country of citizenship"), not a
  // residence question, so it needs its own stored field
  // (profile.citizenshipCountry) rather than reusing addressCountry.
  function isCitizenshipQuestion(normalizedQuestionText) {
    return normalizedQuestionText.includes("citizenship") || normalizedQuestionText.includes("citizen of");
  }

  // Confirmed real across MULTIPLE, wildly different ATS platforms
  // (BambooHR's <fieldset><legend>Phone</legend> wrapping a Country
  // selector + number input as siblings; Recruitee's div wrapping a
  // flag/country dropdown + number input the same way) — phone widgets
  // very commonly bundle a SEPARATE country/dial-code selector immediately
  // next to the number field, using completely different markup and class
  // names from site to site. Rather than hard-code each site's specific
  // structure (which only ever covers the one site just inspected — not a
  // scalable way to handle this across the 200+ ATS platforms real job
  // postings span), this looks for that STRUCTURAL pattern generically:
  // any select/combobox sharing a close-by container with the phone field
  // itself, checked tightest-scope-first so an unrelated widget elsewhere
  // in a larger surrounding section isn't picked up by mistake.
  function findNearbyCountrySelector(phoneField) {
    const candidates = [
      phoneField.parentElement,
      phoneField.closest("fieldset"),
      phoneField.parentElement?.parentElement,
    ].filter(Boolean);
    for (const container of candidates) {
      const match = deepQueryAll(container, "select, [role='combobox'], button[aria-haspopup='listbox']").find(
        (el) => el !== phoneField
      );
      if (match) return match;
    }
    // Confirmed real (CNA's Workday tenant): "Country Phone Code" is its
    // own sibling form block — outside the phone field's parent/grandparent
    // — and is a multiselect searchBox, not a select/combobox, so the tight
    // search above found nothing, the "+1" was never stripped, and Workday
    // rejected "+18136040929". Look a few levels further out, but ONLY for
    // a field explicitly labeled as the phone's country/dial code.
    // Any input/select/combobox LABELED as the phone's country code — not
    // only known widget shapes: confirmed real (CNA's Workday), the
    // "Country Phone Code*" box is a plain <input> carrying none of the
    // searchBox/combobox markers, so a shape-restricted query missed it.
    // Nearest first; then page-wide, since a form has one phone-code field.
    const PHONE_CODE_LABEL = /country (phone )?code|dial(l)?ing code|phone country|calling code/i;
    const PHONE_CODE_SELECTOR = "input:not([type='hidden']), select, [role='combobox'], button[aria-haspopup]";
    const isPhoneCodeField = (el) =>
      el !== phoneField && isVisible(el) && PHONE_CODE_LABEL.test(labelForField(el) || el.getAttribute("aria-label") || "");
    // Confirmed real (100hires, vue-phone-number-input): the picker's label
    // is blank — only its id/class name it ("MazPhoneNumberInput-8_country_
    // selector", "country-selector__input"), so the label test above never
    // fired and the widget kept its own location-based default (India).
    // Trusted only within a few levels of the phone field, never page-wide,
    // so an address "country-selector" elsewhere can't be mistaken for it.
    const PHONE_CODE_ATTR = /country[_-]?selector|country[_-]?code|dial(l)?(ing)?[_-]?code|calling[_-]?code|phone[_-]?code/i;
    const isPhoneCodeByAttr = (el) =>
      el !== phoneField && isVisible(el) && PHONE_CODE_ATTR.test(`${el.id || ""} ${el.getAttribute("name") || ""} ${el.className || ""}`);
    let node = phoneField.parentElement;
    for (let i = 0; i < 8 && node; i++) {
      const fields = deepQueryAll(node, PHONE_CODE_SELECTOR);
      const match = fields.find(isPhoneCodeField) || (i < 4 ? fields.find(isPhoneCodeByAttr) : null);
      if (match) return match;
      node = node.parentElement;
    }
    const labelled = deepQueryAll(null, PHONE_CODE_SELECTOR).find(isPhoneCodeField);
    if (labelled) return labelled;
    // Confirmed real (Sairam's Workday): a visible "Country Phone Code*"
    // box with a "United States of America (+1)" chip, yet the number still
    // went in as "+1 (913) 263-4096" — the label isn't tied to the input in
    // a way labelForField reads. Last resort: start from the LABEL text and
    // take the box its own form-field block holds.
    for (const label of deepQueryAll(null, "label, legend, [data-automation-id='formLabel']")) {
      if (!PHONE_CODE_LABEL.test(label.textContent || "")) continue;
      const byFor = label.htmlFor ? document.getElementById(label.htmlFor) : null;
      if (byFor && byFor !== phoneField) return byFor;
      // Only a block holding exactly ONE box — never a wrapper that also
      // holds the number/extension fields.
      const block = label.closest('[data-automation-id^="formField"]') || label.parentElement;
      const boxes = [...(block?.querySelectorAll(PHONE_CODE_SELECTOR) || [])];
      if (boxes.length === 1 && boxes[0] !== phoneField) return boxes[0];
    }
    return null;
  }

  // vue-phone-number-input's picker (100hires, actual HTML): a readonly
  // <input class="country-selector__input"> whose options are plain
  // <button class="country-selector__list__item"> rows (calling code + a
  // .dots-text country name) in a virtualized scroller — not a <select>,
  // not role="option", and only the rows in view exist in the DOM.
  function isVuePhoneCountrySelector(el) {
    return Boolean(el.closest?.(".country-selector")?.querySelector(".country-selector__list"));
  }

  async function fillVuePhoneCountrySelector(selector, country, phoneField) {
    const root = selector.closest(".country-selector");
    const list = root.querySelector(".country-selector__list");
    selector.focus();
    selector.click();
    for (let i = 0; i < 10 && getComputedStyle(list).display === "none"; i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const scroller = list.querySelector(".vue-recycle-scroller") || list;
    const findRow = () =>
      Array.from(list.querySelectorAll(".country-selector__list__item")).find((row) =>
        countryTextMatches(row.querySelector(".dots-text")?.textContent || "", country),
      );
    let row = findRow();
    // Virtualized: scroll a screenful at a time until the row renders or
    // the list stops moving (end reached).
    for (let i = 0; !row && i < 80; i++) {
      const before = scroller.scrollTop;
      scroller.scrollTop += Math.max(scroller.clientHeight, 150);
      scroller.dispatchEvent(new Event("scroll"));
      await new Promise((resolve) => setTimeout(resolve, 60));
      row = findRow();
      if (scroller.scrollTop === before) break;
    }
    if (!row) {
      console.log("[DsAutoapply] vue phone country picker: no row for", country);
      selector.blur();
      return false;
    }
    clickMatchedOption(row);
    // Switching country makes the widget re-parse/reformat the number box;
    // put the plain national number back if that dropped or altered it.
    await new Promise((resolve) => setTimeout(resolve, 200));
    const national = nationalPhoneDigits();
    if (national && (phoneField.value || "").replace(/\D/g, "") !== national) {
      setNativeValue(phoneField, national);
    }
    return true;
  }

  // Sets a phone widget's country/dial-code selector to the candidate's
  // stored address country, if one is found nearby (see
  // findNearbyCountrySelector) and one is actually on file. Handles both
  // shapes generically, reusing the same infrastructure already built for
  // every other native-select/custom-combobox field in this file, rather
  // than anything specific to one site's widget.
  // Any Workday application page: its job sites run on several domains
  // (myworkdayjobs.com, myworkdaysite.com, myworkday.com — confirmed real:
  // Equiti on wd12.myworkdaysite.com crashed the same way UMG did) and
  // some companies host it on their own, so Workday's own widget markup
  // counts too.
  function isWorkdayPage() {
    return /(^|\.)myworkday(jobs|site)?\.com$/.test(location.hostname) || !!document.querySelector("[data-uxi-widget-type]");
  }

  // Workday promptOption list, picked without typing: click the box open,
  // scroll the (batch-loaded) list until the country shows, click it.
  // Returns the picked option's text, false when the list opened but the
  // country never appeared, or null when no list opened (caller falls back).
  async function pickPromptOptionByScrolling(input, country) {
    const wanted = normalize(country);
    const dial = PHONE_DIAL_CODES[country];
    const isWanted = (text) => {
      const t = normalize(text);
      return t.startsWith(wanted) && !/minor outlying/.test(t) && (!dial || new RegExp(`\\+${dial}\\b`).test(text));
    };
    let box = input.parentElement;
    for (let depth = 0; depth < 6 && box && !box.querySelector('[data-automation-id="selectedItem"]'); depth++) box = box.parentElement;
    const shownNow = () => Array.from((box || document).querySelectorAll('[data-automation-id="selectedItem"]')).map((el) => el.textContent.trim());
    const already = shownNow().find(isWanted);
    if (already) return already;

    const visibleOptions = () => Array.from(document.querySelectorAll('[data-automation-id="promptOption"]')).filter((o) => o.offsetParent);
    // The input that opens the list is the picker's selectinput (what the
    // live test clicked) — the phone-code finder can hand over the inner
    // searchBox instead, and clicking that opened nothing.
    let opener = input;
    for (let node = input, depth = 0; node && depth < 8; node = node.parentElement, depth++) {
      const found = node.querySelector?.('input[data-uxi-widget-type="selectinput"]');
      if (found) {
        opener = found;
        break;
      }
    }
    opener.click();
    let options = [];
    for (let i = 0; i < 8 && options.length === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      options = visibleOptions();
    }
    if (options.length === 0) {
      console.log("[DsAutoapply] Workday list: no options opened after clicking", opener.getAttribute("data-uxi-widget-type") || opener.getAttribute("data-automation-id") || opener.tagName, "— falling back");
      return null;
    }
    let scroller = options[0].parentElement;
    while (scroller && scroller.scrollHeight <= scroller.clientHeight) scroller = scroller.parentElement;
    let target = null;
    for (let step = 0; step < 60 && !target; step++) {
      target = visibleOptions().find((o) => isWanted(o.textContent || ""));
      if (target || !scroller) break;
      scroller.scrollTop += scroller.clientHeight * 0.8;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    if (!target) {
      console.log("[DsAutoapply] Workday list: no option for", country, "after scrolling — not typing (it crashes some Workday forms)");
      return false;
    }
    const text = target.textContent.trim();
    target.scrollIntoView({ block: "nearest" });
    await new Promise((resolve) => setTimeout(resolve, 200));
    target.click();
    await new Promise((resolve) => setTimeout(resolve, 800));
    // The chosen item's marker, or failing that its text in the box (what the
    // live test saw: "...MinimizedUnited States of America (+1)").
    const ok = shownNow().some(isWanted) || ((box || input.parentElement)?.textContent || "").includes(text);
    console.log("[DsAutoapply] Workday list: picked", text, "by scrolling —", ok ? "box shows it" : `box shows ${JSON.stringify(shownNow())}`);
    return ok ? text : false;
  }

  async function fillNearbyCountrySelector(phoneField) {
    const country = countryForPhoneSelector();
    if (!country) {
      console.log("[DsAutoapply] phone country selector skipped — no country set in your profile");
      return;
    }
    const selector = findNearbyCountrySelector(phoneField);
    if (!selector) {
      console.log("[DsAutoapply] phone country selector skipped — no nearby selector found");
      return;
    }
    const signature = fieldSignature(selector);
    if (attemptedSignatures.has(signature)) return;
    attemptedSignatures.add(signature);

    if (selector.tagName === "SELECT") {
      const option = Array.from(selector.options).find((o) => normalize(o.textContent).includes(normalize(country)));
      if (option) {
        selector.value = option.value;
        selector.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
        recordResult("filled", "Phone country code", `${country} (from your profile)`);
      } else {
        recordResult("skipped", "Phone country code", "Couldn't find a matching option");
      }
      return;
    }

    if (isVuePhoneCountrySelector(selector)) {
      const picked = await fillVuePhoneCountrySelector(selector, country, phoneField);
      recordResult(picked ? "filled" : "skipped", "Phone country code", picked ? `${country} (from your phone number)` : "Couldn't find a matching option");
      return;
    }

    // Confirmed real (UMG's Workday, tested live): TYPING into this picker's
    // search crashed Workday's own form ("Something went wrong"), while
    // clicking it open, scrolling the list and clicking the country worked
    // — and replaced the pre-selected "India (+91)". Tried first; the
    // type-and-pick flow below only runs when no list opens at all.
    if (isMultiselectSearchBox(selector)) {
      const picked = await pickPromptOptionByScrolling(selector, country);
      if (picked !== null) {
        recordResult(picked ? "filled" : "skipped", "Phone country code", picked ? `${picked} (from your phone number)` : `Couldn't find "${country}" in the list — please choose it directly`);
        return;
      }
    }
    // Workday's searchBox multiselect needs its own type-and-pick flow.
    const filled = isMultiselectSearchBox(selector)
      ? await fillMultiselectSearch(selector, [country], "Phone country code")
      : await fillCustomCombobox(selector, country, "Phone country code");
    recordResult(filled ? "filled" : "skipped", "Phone country code", filled ? `${country} (from your phone number)` : "Couldn't find a matching option");
  }

  // Gender and disability status ARE actual stored, opt-in fields (unlike
  // the rest of the sensitive list above) — the candidate explicitly chose
  // to set them (in their candidate profile for gender, in Settings ->
  // Screening Questions for disability status), so suggesting them back
  // isn't a guess, it's their own stated answer. Still never auto-inserted:
  // rendered as a review-before-insert card like every other AI/stored-data
  // suggestion in this file, since the exact wording a given ATS offers
  // ("Man"/"Woman" vs "Male"/"Female") may not match verbatim. Left unset by
  // default — a candidate who never sets these still gets the safe,
  // leave-it-for-me-to-answer treatment.
  const GENDER_SYNONYM_GROUPS = [
    { synonyms: ["male", "man", "cisgender man", "cis man"] },
    { synonyms: ["female", "woman", "cisgender woman", "cis woman"] },
    { synonyms: ["non binary", "nonbinary", "genderqueer"] },
  ];

  function bestGenderOptionText(optionTexts) {
    const stored = normalize(profile?.gender || "");
    if (!stored) return null;
    const exact = optionTexts.find((t) => normalize(t) === stored);
    if (exact) return exact;
    const group = GENDER_SYNONYM_GROUPS.find((g) => g.synonyms.includes(stored));
    if (!group) return null;
    return optionTexts.find((t) => group.synonyms.includes(normalize(t))) || null;
  }

  const DISABILITY_SYNONYM_GROUPS = [
    { synonyms: ["yes", "i have a disability", "i identify as having a disability"] },
    { synonyms: ["no", "i do not have a disability", "i don't have a disability"] },
    { synonyms: ["prefer not to say", "i don't wish to answer", "decline to answer", "prefer not to answer", "i do not wish to answer"] },
  ];

  // Veteran-status option for the saved answer (default No): "Not a
  // Protected Veteran" / "I am not a protected veteran" — confirmed real
  // (Ford, Samsara). A plain "no" isn't a word in those, so the generic
  // matcher missed them.
  function bestVeteranOptionText(optionTexts) {
    const stored = normalize(eeoVeteranStatusText() || "");
    const n = (t) => normalize(t);
    // Confirmed real (Seagate's SAP SuccessFactors): the placeholder "No
    // Selection" matched "^no" and got picked as the answer.
    optionTexts = optionTexts.filter((t) => !/^no selection$|^none selected$|^select( one)?$/.test(n(t)));
    if (stored === "no") {
      return optionTexts.find((t) => /\bnot\b.*\bveteran\b|^no\b|\bnot a veteran\b/.test(n(t)) && !/\b(decline|don t wish|do not wish|prefer not)\b/.test(n(t))) || null;
    }
    if (stored === "yes") {
      return optionTexts.find((t) => /\b(identify as|i am)\b.*\bveteran\b/.test(n(t)) && !/\bnot\b/.test(n(t))) || null;
    }
    if (stored) return optionTexts.find((t) => /\b(decline|don t wish|do not wish|prefer not|choose not)\b/.test(n(t))) || null;
    return null;
  }

  function isVeteranQuestion(normalizedQuestionText) {
    return normalizedQuestionText.includes("veteran");
  }

  function bestDisabilityOptionText(optionTexts) {
    const stored = normalize(eeoDisabilityText() || "");
    if (!stored) return null;
    const exact = optionTexts.find((t) => normalize(t) === stored);
    if (exact) return exact;
    // Long wordings (Ford: "No, I do not have a disability and have not had
    // one in the past"; "Yes, I have a disability, or have had one ...").
    const declineish = (n) => /\b(not want|don t want|do not wish|don t wish|decline|prefer not|choose not)\b/.test(n);
    if (stored === "no") {
      const no = optionTexts.find((t) => { const n = normalize(t); return /\b(do not|don t) have a disability\b|^no\b/.test(n) && !declineish(n); });
      if (no) return no;
    }
    if (stored === "yes") {
      const yes = optionTexts.find((t) => { const n = normalize(t); return /^yes\b|\bi have a disability\b/.test(n) && !declineish(n); });
      if (yes) return yes;
    }
    const group = DISABILITY_SYNONYM_GROUPS.find((g) => g.synonyms.includes(stored));
    if (!group) return null;
    return optionTexts.find((t) => group.synonyms.includes(normalize(t))) || null;
  }

  let profile = null;
  // Our Candidate model has no per-user jobPreferences (salary/shift/
  // availability/disability status) — always null here, which every reader
  // already treats as "nothing to suggest, leave for the consultant to
  // answer" via optional chaining.
  let jobPreferences = null;
  // Raw CandidateEeoProfile doc, kept separately from jobPreferences —
  // sensitiveSelfIdFreeText/SingleValue/CheckboxTargets below read this
  // directly to answer isSensitiveSelfIdQuestion's categories. Race/
  // ethnicity auto-fills directly from it (user's explicit choice); every
  // other category here (veteran status, sexual orientation, LGBTQ, age
  // range, diversity survey) still only ever suggests, requiring the
  // consultant's own "Insert" click before anything is actually filled.
  let eeoProfile = null;
  let resumeFileUrl = null;
  // The actual ResumeVersion/MasterResume fileName (e.g.
  // "Divya-I-Zelis-v1.docx") — used by attachResumeFile() so the file
  // handed to the ATS's upload field carries its real name instead of a
  // generic placeholder.
  let resumeFileName = null;
  // True when resumeFileUrl came from the fallback below rather than the
  // job-specific customized resume — lets the sidebar say so, instead of
  // silently attaching a generic resume while claiming success as if it
  // were the tailored one.
  let resumeIsFallbackPrimary = false;
  let resumeSkills = [];
  // The resume version carries the candidate's WHOLE skill list, so what
  // actually gets typed into a skills field is narrowed to the ones the job
  // description mentions (see skillsForJob). Cached against the exact
  // resumeSkills array it was computed from, so a later re-fetch recomputes.
  let jobDescriptionText = null;
  let jobDescriptionFetched = false;
  let filteredSkillsCache = null;
  let filteredSkillsSource = null;
  const MAX_SKILLS_TO_FILL = 15;
  const MIN_JD_MATCHED_SKILLS = 5;
  // Pre-generated at optimization time (ResumeVersion.coverLetter) — fetched
  // alongside the resume file/skills in getResumeFileUrl(), not generated
  // on demand.
  let resumeCoverLetter = null;
  // Plain-text rendering of the resume (ResumeVersion.content, or
  // MasterResume.parsedText as fallback) — confirmed real (a BrassRing
  // portal): some ATS forms have a REQUIRED "paste your resume as plain
  // text" textarea alongside the file upload, not just the file itself.
  let resumeRawText = null;
  let pendingHandoff = null;
  let sidebarShadow = null;
  let sidebarHost = null;
  // Remote-suggestion bridge state (see sendRemoteSuggestion/showSuggestionCard
  // and the message listener near createSuggestionItem). Non-top frames use
  // pendingRemoteInserts to hold onto the REAL insert callback (a closure
  // over a live DOM element only this frame can reference) while the top
  // frame displays the card; the top frame uses remoteSuggestionSources to
  // remember which frame's window a given suggestion came from, so an
  // Insert click can be relayed back to the right place.
  let remoteSuggestionIdCounter = 0;
  const pendingRemoteInserts = new Map();
  const remoteSuggestionSources = new Map();
  let filledCount = 0;
  let skippedCount = 0;
  // True once fillField has encountered a real <input type="file"> at
  // least once this scan — used to detect ATS widgets (confirmed real on
  // SAP SuccessFactors) that render a resume-upload UI entirely out of
  // <div>/<span> elements, creating the actual file input only after a
  // click (often opening the native OS picker at that point, which no
  // script can drive) — meaning our scan never sees one to even attempt.
  let resumeFileInputFound = false;
  // Signatures of upload boxes the résumé was attached to — see fillField's
  // once-per-page check.
  const resumeAttachedSignatures = [];
  let resumeUploadFallbackShown = false;
  // Human-readable trace of every fill attempt, shown directly in the
  // sidebar — not just a bare count — since digging through the DevTools
  // console to figure out what happened was real, reported friction.
  const fieldResults = [];
  const seenFields = new WeakSet();
  // Tracks logical fields (by a stable signature, not DOM node identity) that
  // we've already attempted to fill once. SPA forms like Workday's often
  // recreate the same field as a brand-new DOM node on re-render, which
  // would otherwise look "new" and empty to us and get refilled — silently
  // overwriting anything the user just deliberately cleared. Once attempted,
  // a field is never auto-filled again, full stop.
  const attemptedSignatures = new Set();
  // The element each fillField() signature was last seen on — lets a
  // page-re-rendered (replaced, empty) field be told apart from one the
  // user cleared by hand (same element). See fillField.
  const attemptedFieldElements = new Map();
  // Signatures of text fields the extension itself filled — see
  // manualFill(): a page step that wiped them (Ford's "Import profile")
  // gets them refilled on the next explicit Fill click.
  const extensionFilledSignatures = new Set();

  // Fields/radio-groups the deterministic matchers didn't recognize, queued
  // for a single batched AI classification call after each fill pass (never
  // per-field — see runClassificationPass). Signature sets prevent the same
  // still-unresolved field from being re-queued on every re-scan.
  let pendingClassificationItems = [];
  const queuedFieldSignatures = new Set();
  const queuedRadioGroupNames = new Set();

  function fieldSignature(field) {
    return [
      field.tagName,
      field.name || "",
      field.id || "",
      field.getAttribute("placeholder") || "",
      field.getAttribute("aria-label") || "",
      // Confirmed real (ClearCompany, actual HTML): Resume, Cover Letter and
      // Certifications are three identical <input type="file" name="files[]">
      // with no id/label, so all three shared one signature — once the
      // resume slot was handled, the other two read as "already attempted"
      // and were silently skipped. Their own block titles tell them apart.
      field.type === "file" ? fileInputBlockTitle(field) : "",
    ].join("|");
  }

  // A résumé upload whose purpose is to PARSE the résumé into the form
  // ("Import your profile", "Autofill with résumé", "Upload your résumé to
  // apply faster") — not the application's own Résumé attachment.
  const RESUME_IMPORT_TEXT = /\b(import your profile|import profile|import from resume|autofill with (your )?resume|auto fill with (your )?resume|parse (your )?resume|apply faster with (your )?resume|quick apply with (your )?resume)\b/;
  function isResumeImportUpload(input, blockTitle) {
    if (RESUME_IMPORT_TEXT.test(normalize(blockTitle || ""))) return true;
    let node = input.parentElement;
    for (let depth = 0; depth < 8 && node && node !== document.body; depth++) {
      if (node.querySelectorAll('input[type="file"]').length > 1) break;
      const heading = node.querySelector("h1, h2, h3, h4, h5, h6, legend, [class*='title'], [class*='header']");
      if (heading && RESUME_IMPORT_TEXT.test(normalize(heading.textContent || ""))) return true;
      node = node.parentElement;
    }
    return false;
  }

  // The title of the smallest page block that holds this file input and no
  // other one — e.g. ClearCompany's <div class="form-field ... coverletter">
  // whose first child <div class="control-label field-title"> reads "Cover
  // Letter", several levels above an otherwise unlabeled input. Only
  // title-shaped children count (headings/label/legend, or a class naming a
  // label/title/header), never the upload widget's own "File"/"Upload"/
  // "Dropbox" button text. "" when there's no such title.
  function fileInputBlockTitle(input) {
    let node = input.parentElement;
    for (let depth = 0; depth < 10 && node && node !== document.body; depth++) {
      if (node.querySelectorAll('input[type="file"]').length > 1) break;
      for (const child of node.children) {
        if (child.contains(input)) continue;
        // Also an element identified as a label by id — confirmed real
        // (Rippling): <div class="css-1w8xq0"><span id="field-4-label">Résumé
        // </span></div>, hashed class names, so the class test can't see it;
        // Résumé and Cover letter uploads then shared one signature and the
        // cover letter was skipped as "already attempted".
        const isTitleShaped =
          /^(H[1-6]|LABEL|LEGEND)$/.test(child.tagName) ||
          /(^|[\s_-])(label|title|header|heading)/i.test(child.className || "") ||
          /-label$/i.test(child.id || "") ||
          Boolean(child.querySelector?.('[id$="-label"]'));
        const text = (child.textContent || "").replace(/\s+/g, " ").trim();
        if (isTitleShaped && text && text.length <= 60) return normalize(text);
      }
      node = node.parentElement;
    }
    return "";
  }

  function sendMessage(message) {
    return new Promise((resolve) => chrome.runtime.sendMessage(message, resolve));
  }

  // Shadow-DOM-piercing query — confirmed real (Darwinbox): its form
  // fields aren't plain page elements at all. <dbx-textinput>/<dbx-dropdown>
  // are custom elements whose actual <input>/options render inside an open
  // shadow root (<template shadowrootmode="open">), which a normal
  // document.querySelectorAll simply cannot see — every scan came back
  // with zero fields, not because they were unrecognized, but because they
  // were architecturally invisible. This recursively searches a root AND
  // descends into every shadow root found anywhere under it, so it behaves
  // exactly like a normal querySelectorAll on any site that doesn't use
  // shadow DOM at all (the vast majority), while also reaching in on the
  // ones that do.
  function deepQueryAll(root, selector) {
    const scope = root || document;
    const results = Array.from(scope.querySelectorAll(selector));
    const all = scope.querySelectorAll("*");
    for (const el of all) {
      // Our own sidebar lives in an open shadow root too — its boxes (the
      // AI answer boxes, the "Ask about a question" box) are never form
      // fields, so the scan never looks inside it.
      if (el.shadowRoot && el.id !== "dsautoapply-autofill-host") {
        results.push(...deepQueryAll(el.shadowRoot, selector));
      }
    }
    return results;
  }

  // The chain of elements from `el` outward through each shadow boundary it
  // sits inside, ending with the outermost shadow HOST (a real light-DOM
  // element) — used because .closest()/document.querySelector cannot cross
  // OUT of a shadow root: a field's actual <label> often lives in the
  // light DOM as a sibling of the shadow-hosting custom element itself
  // (confirmed real: Darwinbox's <label>Personal mobile no</label> sits
  // next to <dbx-textinput>, not inside its shadow root), so label lookup
  // needs to retry from each level of this chain, not just the field.
  function shadowHostChain(el) {
    const chain = [el];
    let node = el;
    while (node) {
      const root = node.getRootNode();
      if (root instanceof ShadowRoot) {
        chain.push(root.host);
        node = root.host;
      } else {
        break;
      }
    }
    return chain;
  }

  function normalize(text) {
    return (text || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  }

  // "Today's Date", "Current Date", "Date (today)", or a bare "Date" /
  // "Date Signed" on a signature block — all mean the date of filling.
  function isTodaysDateLabel(label) {
    const text = normalize(label);
    return /\b(today s date|todays date|today date|current date|date today|date signed|signature date|date of signature)\b/.test(text) || text === "date";
  }

  // A date split into separate Month/Day/Year spinbutton inputs sharing one
  // wrapper (Workday's dateInputWrapper), or null for an ordinary field.
  // Month and Year must both be present; Day is optional (month/year-only).
  function segmentedDateInputs(field) {
    if (field.getAttribute("role") !== "spinbutton") return null;
    const wrapper = field.closest('[data-automation-id="dateInputWrapper"], [role="group"]');
    if (!wrapper) return null;
    const byLabel = (name) =>
      Array.from(wrapper.querySelectorAll('input[role="spinbutton"]')).find(
        (input) => normalize(input.getAttribute("aria-label") || "") === name,
      ) || null;
    const segments = { month: byLabel("month"), day: byLabel("day"), year: byLabel("year") };
    return segments.month && segments.year ? segments : null;
  }

  // A date split across sibling controls sharing an id prefix: "<p>_Month",
  // "<p>_Date"/"<p>_Day", "<p>_Year" (iCIMS). Month and Year must exist.
  const offeredSplitDates = new Set();
  function splitDateParts(field) {
    const match = (field.id || "").match(/^(.+)_(Month|Date|Day|Year)$/);
    if (!match) return null;
    const get = (suffix) => document.getElementById(`${match[1]}_${suffix}`);
    const month = get("Month");
    const year = get("Year");
    if (!month || !year) return null;
    return { prefix: match[1], month, day: get("Date") || get("Day"), year };
  }

  // The question a split date answers: the nearest ancestor (kept small, so
  // it can't swallow a neighbouring question) whose own text reads as more
  // than the parts' "Month"/"Day"/"Year" labels.
  function splitDateQuestionText(parts) {
    let node = parts.month.parentElement;
    for (let i = 0; i < 6 && node; i++) {
      if ([parts.day, parts.year].every((p) => !p || node.contains(p))) {
        const text = (node.innerText || "").trim();
        if (text.length > 600) return "";
        if (/[a-z]{4,}/i.test(text.replace(/\b(month|day|year|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\b/gi, ""))) return text;
      }
      node = node.parentElement;
    }
    return "";
  }

  // Picks each part: a <select> by its option text (Jan / January / 10 /
  // 2026), a text box by typing. Returns whether every part took.
  async function fillSplitDate(parts, date) {
    const SHORT = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
    const m = date.getMonth();
    const wanted = [
      [parts.month, (t) => t.startsWith(SHORT[m]) || Number(t) === m + 1],
      [parts.day, (t) => Number(t) === date.getDate()],
      [parts.year, (t) => Number(t) === date.getFullYear()],
    ];
    let ok = true;
    for (const [el, matches] of wanted) {
      if (!el) continue;
      if (el.tagName === "SELECT") {
        const option = [...el.options].find((o) => normalize(o.textContent) && matches(normalize(o.textContent)));
        if (!option) {
          ok = false;
          continue;
        }
        el.value = option.value;
        el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
        el.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
        ok = ok && el.value === option.value;
      } else {
        const value = el === parts.year ? String(date.getFullYear()) : el === parts.day ? String(date.getDate()) : String(m + 1);
        ok = setNativeValue(el, value) && ok;
      }
      await new Promise((resolve) => setTimeout(resolve, 80));
    }
    return ok;
  }

  // Types each Month/Day/Year spinbutton its own part. Confirmed real (Bose's
  // Workday "When are you available to start?"): Workday keeps its OWN
  // "active segment", updated a moment after a segment is focused — typing
  // the Day right away still went into Month ("16" clamped to 12, Day left
  // empty: "12/DD/2026"). So each segment is clicked and focused, given time
  // to become active, then typed; all three are checked afterwards, with one
  // slower retry before reporting failure.
  async function typeSegmentedDate(parts) {
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const present = parts.filter(([input]) => input);
    const matches = () => present.every(([input, value]) => Number(input.value || input.getAttribute("aria-valuenow")) === Number(value));
    for (const pause of [150, 450]) {
      for (const [input, value] of present) {
        const section = input.parentElement;
        for (const type of ["mousedown", "mouseup", "click"]) {
          section?.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, composed: true, view: window }));
        }
        input.focus();
        input.dispatchEvent(new Event("focus", { bubbles: true, composed: true }));
        await sleep(pause);
        typeStringInto(input, value);
        await sleep(pause);
      }
      present[present.length - 1]?.[0].blur();
      await sleep(150);
      if (matches()) return true;
      console.log("[DsAutoapply] segmented date didn't take on the first try — got", present.map(([i]) => i.value).join("/"), "; retrying slower");
    }
    return matches();
  }

  // Formats the current date the way the field expects: ISO for a native
  // date input, otherwise following any placeholder hint (DD/MM/YYYY,
  // YYYY-MM-DD), defaulting to US MM/DD/YYYY.
  function formatTodayForField(field) {
    const now = new Date();
    const yyyy = String(now.getFullYear());
    const mm = String(now.getMonth() + 1).padStart(2, "0");
    const dd = String(now.getDate()).padStart(2, "0");
    if (field.type === "date") return `${yyyy}-${mm}-${dd}`;
    const hint = (field.getAttribute("placeholder") || "").toLowerCase();
    if (/^y{2,4}\W?m{1,2}\W?d{1,2}$/.test(hint)) return `${yyyy}-${mm}-${dd}`;
    if (/^d{1,2}\W?m{1,2}\W?y{2,4}$/.test(hint)) return `${dd}/${mm}/${yyyy}`;
    return `${mm}/${dd}/${yyyy}`;
  }

  // Like `el.textContent`, but excludes non-visible text nodes. Originally
  // just stripped <title>/<style>/<script> tags (SVG <title> was the first
  // confirmed offender — flag icons pair an accessibility <title> with a
  // visible label span, and plain .textContent concatenates both with no
  // separator, e.g. "United States" + "United States" -> "United
  // StatesUnited States", wrongly read as an already-answered value).
  //
  // That tag-stripping approach didn't generalize, though — confirmed real
  // (isolved's ATS, via NBME): a "State/Province" combobox's CLOSED,
  // display:none listbox holds all 50+ state names as real DOM text
  // permanently (a common accessible-combobox pattern: the full listbox
  // exists in the DOM at all times, just visually hidden until opened),
  // and none of those elements are <title>/<style>/<script> — the entire
  // hidden option list leaked into "currentText" as one giant concatenated
  // string, which is non-empty and doesn't match a placeholder pattern, so
  // the field was wrongly treated as already-answered and silently skipped
  // — never filled, never even queued for the AI fallback.
  //
  // innerText (read from the LIVE element, not a detached clone —
  // innerText on a disconnected node returns nothing meaningful, since it
  // has no layout) reflects actual CSS rendering, so both problems — a
  // non-rendered <title> and an entire display:none subtree — are excluded
  // by the same mechanism, not two different special cases.
  function visibleText(el) {
    if (!el) return "";
    return el.innerText || "";
  }

  // Walks the FLAT tree (what's actually rendered): into shadow roots, and
  // through <slot>s to whatever is assigned to them — the parts plain
  // .textContent never follows.
  function deepText(node) {
    if (!node) return "";
    if (node.nodeType === Node.TEXT_NODE) return node.textContent;
    if (node.nodeType !== Node.ELEMENT_NODE && node.nodeType !== Node.DOCUMENT_FRAGMENT_NODE) return "";
    if (node.tagName === "STYLE" || node.tagName === "SCRIPT" || node.tagName === "TEMPLATE") return "";
    if (node.tagName === "SLOT") return node.assignedNodes({ flatten: true }).map(deepText).join(" ");
    const children = node.shadowRoot ? node.shadowRoot.childNodes : node.childNodes;
    return Array.from(children).map(deepText).join(" ");
  }

  // Confirmed real, serious (Mattel/SmartRecruiters' Race, Gender and
  // years-of-experience dropdowns): every rendered option is a <div
  // role="option"> whose .textContent is whitespace only — the visible
  // label ("Male", "Asian (Not Hispanic or Latino)", "7-10") lives in shadow
  // DOM. Reading options with .textContent filtered every one of them out
  // as empty, so matching compared "Male" against nothing, and the AI
  // fallback was sent an EMPTY option list and correctly answered null —
  // every /match-dropdown-options response that day was the same 18-byte
  // {"matches":[null]}. Plain .textContent still wins when it has real
  // text (every other site), then label attributes, then the flat-tree walk.
  function optionText(el) {
    if (!el) return "";
    const direct = (el.textContent || "").trim();
    if (direct) return direct.replace(/\s+/g, " ");
    const attr = el.getAttribute("aria-label") || el.getAttribute("label") || el.getAttribute("title");
    if (attr && attr.trim()) return attr.trim();
    const flat = deepText(el).replace(/\s+/g, " ").trim();
    // Confirmed real (Mattel/SmartRecruiters): the shadow DOM renders each
    // label twice ("Male Male", "Asian (Not Hispanic or Latino) Asian (Not
    // Hispanic or Latino)"), which broke exact matching. Collapse an exact
    // repeated half back to one copy.
    const words = flat.split(" ");
    if (words.length % 2 === 0) {
      const half = words.length / 2;
      const first = words.slice(0, half).join(" ");
      if (first === words.slice(half).join(" ")) return first;
    }
    return flat;
  }

  // Whether a dropdown's shown country is the same country as the profile's
  // ("united states of america" / "usa" for "United States"). Whole words
  // plus aliases for the common long/short spellings; a minor territory
  // that starts with the same words ("United States Minor Outlying
  // Islands") is never treated as the same country.
  const COUNTRY_TEXT_ALIASES = {
    "united states": ["united states of america", "usa", "us", "u s a", "u s"],
    "united kingdom": ["uk", "great britain", "united kingdom of great britain and northern ireland"],
    "united arab emirates": ["uae"],
  };
  function countryTextMatches(shownText, profileCountry) {
    const shown = normalize(shownText);
    const wanted = normalize(profileCountry);
    if (!shown || !wanted) return false;
    const names = [wanted, ...(COUNTRY_TEXT_ALIASES[wanted] || [])];
    if (names.includes(shown)) return true;
    // "United States of America (+1)" style text, minus a minor-territory
    // name that merely starts with the same words.
    return names.some((n) => containsWholeWords(shown, n)) && !/minor outlying|virgin islands/.test(shown);
  }

  // Option text minus a trailing dial code: "United States of America (+1)"
  // -> "united states of america".
  function optionCoreText(text) {
    return normalize((text || "").replace(/\(\s*\+\s*\d+\s*\)\s*$/, ""));
  }

  // Confirmed real (CNA's Workday Country list): "United States" matched
  // "United States Minor Outlying Islands" — it contains the words and
  // sorts first. Per the recruiter: United States (or "+1") ALWAYS means
  // "United States of America". Picks the full official name first, and
  // never a territory that merely starts with the same words.
  const US_NAMES = ["united states", "united states of america", "usa", "us", "u s a", "u s", "america"];
  const US_TERRITORY = /minor outlying|virgin islands|samoa|guam|puerto rico|northern mariana/;
  function preferredCountryOption(options, target) {
    if (!US_NAMES.includes(target)) return null;
    const core = (o) => optionCoreText(optionText(o));
    return (
      options.find((o) => core(o) === "united states of america") ||
      options.find((o) => core(o) === "united states") ||
      options.find((o) => ["usa", "us"].includes(core(o))) ||
      null
    );
  }

  // Whole-word match, but when several options contain the target, the
  // CLOSEST one (fewest extra words) wins instead of whichever sorts first.
  function closestWholeWordOption(options, target) {
    const isUs = US_NAMES.includes(target);
    let best = null;
    let bestExtra = Infinity;
    for (const o of options) {
      const text = normalize(optionText(o));
      if (isUs && US_TERRITORY.test(text)) continue;
      if (!(containsWholeWords(text, target) || containsWholeWords(target, text))) continue;
      const extra = Math.abs(text.split(" ").length - target.split(" ").length);
      if (extra < bestExtra) {
        best = o;
        bestExtra = extra;
      }
    }
    return best;
  }

  // Whole-word containment on normalize()d text. Raw substring matching
  // picked "Female" for target "Male" ("female".includes("male")).
  function containsWholeWords(haystack, needle) {
    return !!needle && ` ${haystack} `.includes(` ${needle} `);
  }

  // Confirmed real, serious (KKR/Greenhouse Education section): for a
  // react-select-shaped combobox trigger, the element every caller here
  // passes around as "button" is often the internal filter/search <input>
  // itself (see scanAndFillGenericComboboxes' own selector, which matches
  // `input[id^="react-select-"][id$="-input"]` directly) — an <input> has
  // no rendered text-node children at all, so visibleText(button) is
  // ALWAYS "" for it, and its .value gets reset back to "" by the widget
  // the instant a real selection commits (the chosen label is shown in a
  // sibling "single value" div instead, not the input). Checking
  // visibleText(button)/button.value straight on that input therefore
  // reads as "empty" both before AND after a genuinely successful
  // selection — School correctly matched and clicked "Indiana Wesleyan
  // University" (visible, highlighted, in the open dropdown) yet every
  // check reading the bare input reported it as unanswered/failed.
  // Climbing a few ancestor levels to read the sibling display text
  // instead works the same way a human eye would, without hard-coding any
  // one site's specific class names (react-select's own generated prefix
  // varies per integration) — stopping at the first ancestor that shows
  // ANY text at all keeps this from accidentally sweeping up an unrelated
  // wider container's content.
  //
  // Confirmed real, serious (KKR/Greenhouse's phone/country-code widget):
  // that "first ancestor with any text" rule isn't safe on its own — this
  // field pairs its <input> with a PERMANENTLY-present, only-visually-
  // hidden 244-country option list sitting a couple of ancestors up (the
  // exact same "closed but not actually excluded from innerText" fragility
  // already documented on isolved's State/Province combobox above, just a
  // phone widget instead of a state picker). Climbing straight into it read
  // the entire concatenated country list ("244 results found...afghanistan
  // 93...zimbabwe 263") as if it were the field's own selected value,
  // wrongly marking Phone as "already answered" and skipping it outright.
  // A genuine single selected value (a school, degree, or country name) is
  // always short; anything this long is almost certainly a leaked option
  // list, not a real answer, and climbing further would only ever find
  // MORE of the same list, never less — so this stops outright rather than
  // trying the next ancestor up.
  const VALIDATION_MESSAGE_TEXT = /^(this field is required|required|this is a required field|please (select|choose|enter|make a selection)\b.*|field is required)\.?$/i;

  function comboboxDisplayText(button) {
    if (button.tagName !== "INPUT") {
      return normalize(visibleText(button) || button.value || "");
    }
    let container = button.parentElement;
    for (let i = 0; i < 3 && container; i++) {
      // Confirmed real (Mattel/SmartRecruiters): once the site flags an
      // empty required dropdown, its red "This field is required." message
      // sits in the same container and was read back as the CURRENT VALUE
      // — every later pass then skipped the field as "already answered".
      // Also drop the field's OWN label line — confirmed real (Mattel's
      // City autocomplete): its "City*" label shares this container, and
      // "city" was read back as the current value, so the field was
      // skipped as "already answered" while visibly empty. A line ending in
      // the required-marker "*" is a label, never a selected value.
      const ownLabel = normalize(labelForField(button));
      const raw = visibleText(container)
        .split("\n")
        .filter((line) => {
          const trimmed = line.trim();
          if (VALIDATION_MESSAGE_TEXT.test(trimmed)) return false;
          if (/\*$/.test(trimmed)) return false;
          if (ownLabel && normalize(trimmed) === ownLabel) return false;
          return true;
        })
        .join("\n")
        .trim();
      if (raw) return raw.length <= 100 ? normalize(raw) : "";
      container = container.parentElement;
    }
    return normalize(button.value || "");
  }

  function labelForOne(field) {
    if (field.id) {
      const byFor = document.querySelector(`label[for="${CSS.escape(field.id)}"]`);
      // Confirmed real, serious (SmartRecruiters' "spl-form" Web Components,
      // via actual HTML): this label's own light-DOM subtree is often just
      // a chain of nested custom elements ending in an EMPTY
      // <slot name="label-content"> — the real, visible question text
      // ("Are you at least 18 years of age?") lives in a completely
      // separate SIBLING <span slot="label-content"> (a direct child of the
      // same custom element the label's `for` points to), which only the
      // browser's own shadow-DOM slot projection connects to this label at
      // render time — .textContent never follows that, so it read back as
      // whitespace-only Lit-template padding (truthy as a bare string,
      // which is why the plain `if (byFor?.textContent)` check here used to
      // accept it) instead of empty. Every field on that form fell through
      // to the same generic ancestor heading ("Preliminary questions") as
      // a result, making every AI-answered question indistinguishable from
      // every other and their answers unrecoverably mismatched to the
      // wrong fields. `.trim()` catches the whitespace-only case properly,
      // and the labeled element's own [slot="label-content"] descendant is
      // exactly where this shape's real text lives when that happens.
      const ownText = byFor?.textContent?.trim();
      if (ownText) return ownText;
      const slotted = field.querySelector?.('[slot="label-content"]');
      if (slotted?.textContent?.trim()) return slotted.textContent.trim();
    }
    const closestLabel = field.closest("label");
    if (closestLabel?.textContent) return closestLabel.textContent;
    // Standard accessible-forms pattern for grouped Yes/No questions
    // (confirmed via real HTML: Workday's screening questions wrap each
    // button in a <fieldset> whose <legend> holds the actual question text
    // — "Are you at least 18 years of age?" — with no <label for> and no
    // <label> ancestor at all. Without this, the only text available was
    // the button's own generic aria-label ("Select One Required"), which
    // carries no question content to match against.
    const legend = field.closest("fieldset")?.querySelector("legend");
    if (legend?.textContent) return legend.textContent;
    // Standard ARIA labelling — confirmed real (Rippling, actual HTML): every
    // field is <... aria-labelledby="field-88-label"> pointing at a sibling
    // <span id="field-88-label">Gender</span>, with no <label> at all; a
    // combobox's own aria-label is just its placeholder ("Select..."). Never
    // read before, so Gender/Race/eligibility dropdowns and placeholder-less
    // inputs (salary) went unrecognized. A self-reference (the field's own
    // id, i.e. its current value text) is skipped. Checked after the real-
    // <label>/legend strategies above so already-working sites keep theirs.
    const labelledBy = field.getAttribute?.("aria-labelledby");
    if (labelledBy) {
      const text = labelledBy
        .split(/\s+/)
        .filter((id) => id && id !== field.id)
        .map((id) => document.getElementById(id)?.textContent?.trim())
        .filter(Boolean)
        .join(" ");
      if (text) return text;
    }
    // Bootstrap-style wrapper convention (confirmed real: Darwinbox's
    // ".form-group" divs) — a light-DOM sibling <label> for a
    // shadow-hosting custom element that isn't referenced by `for=` at
    // all, just positioned before it inside a shared container.
    const group = field.closest(".form-group, [class*='form-group']");
    const groupLabel = group?.querySelector("label");
    if (groupLabel?.textContent) return groupLabel.textContent;
    // Confirmed real (Mattel/SmartRecruiters "Message to the Hiring Team"):
    // the real <textarea> sits in the shadow root of <spl-textarea
    // label="Let the company know about your interest working there"> —
    // the question text is a plain `label` ATTRIBUTE on that custom-element
    // host, with no <label> element anywhere, so the field went unlabeled
    // and was silently dropped before ever reaching the AI. Checked only
    // after every real-<label> strategy above (so the screening page's
    // slot-based labels resolve exactly as before), and only on custom
    // elements (hyphenated tag), so native <option label>/<track label>
    // can't be mistaken for a question.
    if (field.tagName?.includes("-")) {
      const attrLabel = field.getAttribute("label");
      if (attrLabel?.trim()) return attrLabel.trim();
    }
    // Plain-text sibling immediately before the field, with no <label>
    // element, no `for`, and no fieldset/legend at all — confirmed real on
    // Breezy: <span class="date-label">Start date</span><input .../>. Only
    // trusted when it's short plain text, not another field or a stray
    // block of unrelated copy, since sibling proximity alone is a weaker
    // signal than a real label association.
    const prevSibling = field.previousElementSibling;
    const prevText = prevSibling && !prevSibling.matches("input, select, textarea, button") ? prevSibling.textContent?.trim() : "";
    if (prevText && prevText.length < 40) return prevText;
    // Confirmed real (Ashby): each question sits in a
    // .ashby-application-form-field-entry whose <label for="..."> title points
    // at an id the actual input never carries (the location autocomplete and
    // the react-datepicker box have no id at all), so the `for` lookup above
    // finds nothing and the field was only ever seen by its placeholder
    // ("Start typing...", "Pick date...") — never as "Where are you currently
    // located?" / "ideal start-date".
    const ashbyTitle = field.closest(".ashby-application-form-field-entry")?.querySelector(".ashby-application-form-question-title");
    if (ashbyTitle?.textContent?.trim()) return ashbyTitle.textContent;
    // Confirmed real (Rippling custom questions, actual HTML): the question
    // is a <p> in the block just BEFORE the field's <div data-testid="field">,
    // and the field itself carries no label, aria-labelledby or useful
    // aria-label ("Select") — "Are you currently eligible to work in the
    // US?" and "What is your salary expectation?" went unrecognized. Only a
    // preceding block with no form controls of its own, and short text.
    const fieldBlock = field.closest('[data-testid="field"]');
    const header = fieldBlock?.previousElementSibling;
    if (header && !header.querySelector("input, select, textarea, [role='combobox'], [role='checkbox'], [role='radio']")) {
      const headerText = (header.textContent || "").replace(/\s+/g, " ").trim();
      if (headerText && headerText.length <= 300) return headerText;
    }
    return "";
  }

  // Tries label resolution at the field itself, then at each successive
  // shadow host outward — the first strategy that finds real light-DOM
  // text (not nested inside another shadow root) wins. No-op extra cost
  // for the common case (no shadow DOM at all): the chain is just
  // [field], identical to the old single-element behavior.
  // Lever's question card (actual HTML, Magna Legal's form): <li
  // class="application-question"> holding <div class="application-label">
  // <div class="text">Did you graduate?<span class="required">✱</span></div>
  // beside <div class="application-field"> with the inputs — a SIBLING, not
  // a <label>/<legend>. Missing it, a radio group's "question" became its
  // own run-together option text ("yesnocurrently enrolled"), which the AI
  // then answered wrongly, and gender/ethnicity were never recognized.
  function leverQuestionText(field) {
    const card = field.closest?.(".application-question");
    const textEl = card?.querySelector(".application-label .text");
    if (textEl) {
      const clone = textEl.cloneNode(true);
      clone.querySelectorAll(".required").forEach((el) => el.remove());
      return (clone.textContent || "").replace(/\s+/g, " ").trim();
    }
    // Lever's standard EEO rows ("Gender", "Race ⓘ", "Veteran status") put
    // the question directly in .application-label, inside a <label> that
    // also wraps the <select> — so the generic label lookup read "Gender"
    // glued to every option ("GenderSelect ...MaleFemaleDecline to
    // self-identify"), the gender rule never matched, and the AI guessed.
    // Only the label's own text nodes count, skipping any tooltip/icon
    // element nested in it.
    const labelEl = card?.querySelector(".application-label");
    if (!labelEl || labelEl.contains(field)) return "";
    const ownText = Array.from(labelEl.childNodes)
      .filter((n) => n.nodeType === Node.TEXT_NODE)
      .map((n) => n.textContent)
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
    return ownText;
  }

  // Confirmed real (Workable): an icon inside the label carries the SVG
  // fallback "<desc><p>SVGs not supported by this browser.</p></desc>",
  // read as part of the label — "*TitleSVGs not supported by this
  // browser." no longer matched "title", so Title stayed empty. That
  // fallback text is never part of a real label.
  const SVG_FALLBACK_TEXT = /\s*SVGs? (are )?not supported by this browser\.?\s*/gi;
  function labelForField(field) {
    const raw = labelForFieldRaw(field);
    return raw ? raw.replace(SVG_FALLBACK_TEXT, " ").replace(/\s+/g, " ").trim() : raw;
  }

  function labelForFieldRaw(field) {
    // A custom ARIA radio (SmartRecruiters' <spl-radio label="Yes">) is its
    // own option label — climbing its shadow-host chain would return the
    // surrounding QUESTION's label instead.
    if (isAriaRadio(field)) {
      return field.getAttribute("label") || field.getAttribute("aria-label") || optionText(field);
    }
    // Radios/checkboxes keep their own option label ("Yes"); only a single
    // field takes the card's question text.
    if (field.type !== "radio" && field.type !== "checkbox") {
      const lever = leverQuestionText(field);
      if (lever) return lever;
    }
    for (const el of shadowHostChain(field)) {
      const label = labelForOne(el);
      if (label?.trim()) return label;
    }
    // Confirmed real (Normal Computing's Ashby form): "How did you hear about
    // this job?" is a <label> beside its type-to-search <input>, not tied to
    // it by for/id — so the field read as its placeholder ("Start
    // typing...") and the question was never recognized. Fall back to the
    // one <label> in the nearest block that holds this field ALONE.
    let node = field.parentElement;
    for (let depth = 0; depth < 4 && node && node !== document.body; depth++, node = node.parentElement) {
      const controls = node.querySelectorAll('input:not([type="hidden"]), select, textarea');
      if (controls.length > 1) break;
      const labels = node.querySelectorAll("label");
      if (labels.length === 1 && labels[0].textContent.trim()) return labels[0].textContent.trim();
      if (labels.length > 1) break;
    }
    return "";
  }

  // Confirmed real, serious (KKR/Greenhouse, all three on the SAME form):
  // "location"/"city"/"portfolio" are real, common English words that show
  // up as ordinary connective text inside long, unrelated questions, not
  // just as short field labels — matchesWholeWord correctly requires a word
  // boundary, but that only rules out matching as a FRAGMENT of another
  // word (the "ethnicity" bug below), not matching a genuine whole word
  // sitting inside a full sentence about something else entirely.
  // "If yes, please provide details of the role, location and date" (a
  // KKR-interview-history question) got filled with the candidate's home
  // city; "...office/location (city, country)" (a Deloitte-employment
  // question) got filled with it too; "...any of its portfolio companies"
  // (KKR is a PE firm — "portfolio companies" is standard terminology, nothing
  // to do with a personal portfolio site) got misclassified the same way.
  // A genuine short field label ("Location", "City", "Portfolio URL") is
  // always short; a full question that happens to use one of these words
  // as ordinary grammar isn't, whatever it's actually asking about.
  const RISKY_SHORT_WORD_PATTERNS = ["location", "city", "portfolio", "website", "address"];
  // Profile-field keys that, on a long (>60 char) question label, go to the
  // AI to answer the whole question instead — see fillField.
  const LONG_QUESTION_PROFILE_KEYS = [
    "firstName", "lastName", "fullName", "middleName", "email", "phone",
    "addressStreet", "fullAddress", "addressCity", "addressState", "addressPostalCode", "addressCountry",
    "location", "currentLocation", "currentCompany", "currentJobTitle", "skills", "totalExperience",
    "expectedSalary", "noticePeriod", "linkedin", "portfolio", "certifications",
  ];
  // Only refused inside a long (>60 char) question — see classify().
  // "email": confirmed real (UKG/RFA) — "What is the best way to contact
  // you ... and when are you available? Email, phone, text, etc." got just
  // the email address.
  const LONG_QUESTION_RISKY_PATTERNS = ["state", "state/province", "state / province", "province", "email"];

  // A field asking for SOMEONE ELSE's details (referrer, emergency contact,
  // reference, supervisor) — never gets the candidate's own name/email/phone,
  // whether classified by rules or by the AI. Confirmed real, serious (NYU
  // Langone's SilkRoad form: "Referrer's First Name/Last Name/Email").
  const CANDIDATE_IDENTITY_KEYS = ["firstName", "lastName", "fullName", "middleName", "preferredName", "email", "phone"];
  function isAboutAnotherPerson(normalizedText) {
    // "reference(s)" — but not "make reference to …" (confirmed real,
    // Canonical: a question asking the candidate to justify their grades
    // was skipped as a referee's details and never answered).
    return /\b(referrer|referrers|referred by|who referred|referring employee|emergency contact|reference name|references?(?! to\b)|supervisor|supervisors|spouse|next of kin)\b/.test(normalizedText);
  }

  function classify(field) {
    const haystack = normalize(
      [
        field.name,
        field.id,
        field.getAttribute("placeholder"),
        field.getAttribute("aria-label"),
        labelForField(field),
      ].join(" ")
    );
    // The visible label alone counts too — confirmed real (Mattel): label
    // "City" plus an auto-generated id ("spl-form-element_58") made the
    // combined haystack too long, so a genuine "City" field was treated as
    // a long sentence and its "city" pattern was refused.
    const visibleLabel = normalize(labelForField(field));
    const isShortLabel = haystack.length <= 20 || (visibleLabel.length > 0 && visibleLabel.length <= 20);
    // Confirmed real (UKG/RFA Engineering): "If another RFA job opportunity
    // existed in another state, please specify which states ... you would
    // be willing to relocate to." got the candidate's own state ("Texas").
    // A real State box can be longer than 20 chars ("State or Province of
    // Residence"), so these only stop matching inside a full sentence.
    const isLongQuestion = visibleLabel.length > 60;
    const patternIsSafe = (p) =>
      (isShortLabel || !RISKY_SHORT_WORD_PATTERNS.includes(p)) && !(isLongQuestion && LONG_QUESTION_RISKY_PATTERNS.includes(p));
    // Confirmed real, serious (NYU Langone's SilkRoad form): "Referrer's
    // First Name / Last Name / Email Address" got the CANDIDATE's own name
    // and email — claiming they referred themselves. A field about another
    // person never takes the candidate's identity details.
    const aboutAnotherPerson = isAboutAnotherPerson(haystack);

    for (const matcher of FIELD_MATCHERS) {
      if (aboutAnotherPerson && CANDIDATE_IDENTITY_KEYS.includes(matcher.key)) continue;
      if (
        // Confirmed real, serious bug: plain .includes() matched addressCity's
        // "city" pattern INSIDE "ethnicity" (e-t-h-n-i-CITY) and silently
        // filled a "Are you Hispanic/Latino?" ethnicity self-ID question with
        // the candidate's stored city — bypassing the sensitive-question
        // guard entirely, since that only runs in the fallback path reached
        // when classify() returns null, not when it wrongly returns a match.
        // matchesWholeWord requires the pattern to stand as its own word (or
        // phrase, for multi-word patterns like "first name" — a phrase
        // boundary works the same way), so a short pattern can no longer
        // silently match as a fragment of an unrelated, longer word.
        matcher.patterns.some((p) => patternIsSafe(p) && matchesWholeWord(haystack, p)) &&
        !(matcher.excludePatterns || []).some((p) => matchesWholeWord(haystack, p))
      ) {
        return matcher.key;
      }
    }
    return null;
  }

  // `profile` here is a Candidate doc straight from GET /candidates/:id (flat
  // fields — firstName/lastName/email/phone/address/linkedinUrl/githubUrl/
  // portfolioUrl/currentJobTitle/dob), not a nested personalInfo/address
  // object. Candidate.address is a single free-text string, not a
  // {street,city,state,postalCode,country} object, so the structured
  // sub-fields have nothing to return — treated like any unfilled field,
  // not a special case. Inventing a parser to split one
  // address string into sub-fields would be exactly the kind of guessing
  // this file deliberately avoids everywhere else; only the generic
  // single-field "location" category gets a value.
  // Confirmed real (Luxoft): the candidate's stored phone, as freely typed
  // by a consultant (e.g. "+1(940)3906443"), was rejected outright by a
  // stricter validator ("only numbers, minus symbol, and one plus symbol
  // are allowed") — parentheses specifically aren't in that allowlist.
  // Reducing to a leading "+" (if the original had one) plus digits only is
  // the one shape almost every phone validator accepts; nothing so far has
  // required the opposite (a specific punctuated format), so this is a
  // strict improvement, not a trade-off.
  function normalizePhoneForFilling(phone) {
    const hasPlus = phone.trim().startsWith("+");
    const digits = phone.replace(/\D/g, "");
    return hasPlus ? `+${digits}` : digits;
  }

  // Confirmed real (Workday's phone widget): a candidate's own phone
  // number is the only reliable signal for which dial code belongs in a
  // "Country Phone Code" selector — a candidate can live in India and
  // still hold a US phone number (this exact case: address country
  // "India", phone "+15135109003"), and picking the mailing address's
  // country there put "India (+91)" next to a "+1" number, wrong for what
  // the field is actually asking. A mailing address answers "where do
  // they live", not "what's the calling code of THIS number" — the two
  // can diverge for anyone with an international number, so this never
  // falls back to it; only recognizes a US/Canada-shaped "+1" + 10-digit
  // number (the only case actually confirmed) and leaves the field alone
  // rather than guessing when the phone doesn't match that shape.
  // The candidate's phone is stored as the full international number
  // ("+1 (813) 604-0929") plus `phoneCountry` ("United States"), chosen from
  // a dropdown in the Consultant app's edit form. Mirrors the dial codes in
  // Backend's phoneFormat.util.js / Consultant's lib/phone.ts.
  const PHONE_DIAL_CODES = {
    "United States": "1", Canada: "1", India: "91", "United Kingdom": "44", Australia: "61",
    Germany: "49", France: "33", Ireland: "353", Netherlands: "31", Singapore: "65",
    "United Arab Emirates": "971", "Saudi Arabia": "966", Qatar: "974", "New Zealand": "64",
    Pakistan: "92", Bangladesh: "880", "Sri Lanka": "94", Nepal: "977", Philippines: "63",
    Mexico: "52", Brazil: "55", "South Africa": "27", Nigeria: "234", Japan: "81", China: "86",
  };

  // Country for a job site's "Country Phone Code" picker: the stored
  // phoneCountry, else the one the number's own "+code" implies, else
  // United States (+1) — the default the recruiter asked for.
  function countryForPhoneSelector() {
    if (profile?.phoneCountry && PHONE_DIAL_CODES[profile.phoneCountry]) return profile.phoneCountry;
    const digits = (profile?.phone || "").replace(/\D/g, "");
    if ((profile?.phone || "").trim().startsWith("+")) {
      const byLength = Object.entries(PHONE_DIAL_CODES).sort((a, b) => b[1].length - a[1].length);
      const hit = byLength.find(([, code]) => digits.startsWith(code));
      if (hit && hit[1] !== "1") return hit[0];
    }
    return "United States";
  }

  // Confirmed real (ADP Workforce Now): a react-phone-number-input widget
  // (<input class="PhoneInputInput"> beside <select name="phoneCountry">).
  // The national digits typed alone read as an international number, so
  // "9137455368" became India "+91 37…"; the widget's reformatting then
  // failed the read-back and the retry appended a second copy. Pick the
  // phone's country in the widget's own list first, then set the full
  // "+<code><number>" once. null when it doesn't come out right.
  async function fillReactPhoneInput(field) {
    const country = countryForPhoneSelector();
    const code = PHONE_DIAL_CODES[country] || "1";
    const national = nationalPhoneDigits();
    if (!national) return null;
    const select = field.closest(".PhoneInput")?.querySelector("select");
    const option = select && Array.from(select.options).find((o) => normalize(o.textContent) === normalize(country));
    if (option && select.value !== option.value) {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(select, option.value);
      select.dispatchEvent(new Event("change", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
    field.focus();
    setValue.call(field, `+${code}${national}`);
    field.dispatchEvent(new Event("input", { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 250));
    field.blur();
    field.dispatchEvent(new Event("blur", { bubbles: true }));
    return field.value.replace(/\D/g, "") === code + national ? field.value : null;
  }

  // Just the national number ("8136040929"), for a phone field that sits
  // beside its own country-code picker — the code lives in the picker.
  function nationalPhoneDigits() {
    const raw = (profile?.phone || "").trim();
    const digits = raw.replace(/\D/g, "");
    if (!raw.startsWith("+")) return digits;
    const code = PHONE_DIAL_CODES[countryForPhoneSelector()] || "1";
    return digits.startsWith(code) ? digits.slice(code.length) : digits;
  }


  // Confirmed real gap: "Current Company"/"Current Title" screening fields
  // ask for the SAME data QuikTrip's own "current: true" experience entry
  // already holds (company/title are both required on that schema) — only
  // the standalone profile.currentJobTitle field (a distinct, separately
  // filled-in profile field) was ever checked, so a candidate who filled in
  // their Experience section but never separately set that one field got
  // left with an empty deterministic answer, silently falling back to a
  // less reliable AI guess (or, until the fix above, no fallback at all).
  // Deliberately only matches an entry explicitly marked current: true —
  // guessing which of several past jobs is "current" from ordering alone
  // isn't something this file does anywhere else.
  function currentExperienceEntry() {
    return profile?.experience?.find((exp) => exp.current) || null;
  }

  // No street on file: the address line still gets the location parts that
  // ARE stored ("Dallas, Texas, United States") instead of staying empty —
  // the user's explicit choice (a required "Address" box on NYU Langone's
  // SilkRoad form was blocking the application). Falls back to the free-text
  // address. No ZIP here: the form has its own Postal Code field for it.
  function addressWithoutStreet() {
    const parts = [profile?.addressCity, profile?.addressState, profile?.addressCountry].filter(Boolean);
    return parts.length ? parts.join(", ") : profile?.address || null;
  }

  function valueForKey(key) {
    if (!profile) return null;

    switch (key) {
      case "firstName":
        return profile.firstName || null;
      case "lastName":
        return profile.lastName || null;
      case "fullName":
        return [profile.firstName, profile.lastName].filter(Boolean).join(" ") || null;
      case "email":
        return profile.email || null;
      case "phone":
        return profile.phone ? normalizePhoneForFilling(profile.phone) : null;
      // Confirmed real (Wellfound's "Set Your Location*" — placeholder
      // "e.g. San Francisco"): a generic "location" field asking for a
      // single free-text place name means a CITY, not the full mailing
      // address — addressCity is the more correct answer whenever it's
      // set, with the flat address string only as a fallback for a
      // candidate who has that but never filled in the structured
      // addressCity field specifically.
      case "location":
        return profile.addressCity || profile.address || null;
      // City and country side by side ("Tampa, United States"). Falls back to
      // the free-text address, then to where the current job is based, when
      // no structured city/country is stored.
      case "currentLocation": {
        const cityAndCountry = [profile.addressCity, profile.addressCountry].filter(Boolean).join(", ");
        return cityAndCountry || profile.address || currentExperienceEntry()?.location || null;
      }
      case "middleName":
        return profile.middleName || null;
      case "addressStreet":
        return profile.addressStreet || addressWithoutStreet();
      case "fullAddress": {
        // When the same form has its own City/ZIP fields, this box is just
        // line 1 — the street alone, or the parts would be entered twice.
        const hasSeparateParts = deepQueryAll(document, "input, select").some((f) =>
          /\b(city|zip|zipcode|postal|postcode)\b/.test(normalize(labelForField(f) || f.getAttribute("aria-label") || f.name || f.id || "")),
        );
        if (hasSeparateParts) return profile.addressStreet || addressWithoutStreet();
        const stateZip = [profile.addressState, profile.addressPostalCode].filter(Boolean).join(" ");
        const full = [profile.addressStreet, profile.addressCity, stateZip, profile.addressCountry].filter(Boolean).join(", ");
        return full || profile.address || null;
      }
      case "addressCity":
        return profile.addressCity || null;
      case "addressState":
        return profile.addressState || null;
      case "addressPostalCode":
        return profile.addressPostalCode || null;
      case "addressCountry":
        return profile.addressCountry || null;
      case "linkedin":
        return profile.linkedinUrl || null;
      case "portfolio":
        return profile.portfolioUrl || profile.githubUrl || null;
      case "currentJobTitle":
        return profile.currentJobTitle || currentExperienceEntry()?.title || null;
      case "currentCompany":
        return currentExperienceEntry()?.company || null;
      case "phoneDeviceType":
        return "Mobile";
      // Rounded to a whole number — real dropdowns overwhelmingly list
      // whole years ("5 Years", "8 Years"), and the existing generic
      // SELECT/combobox matching here already does substring matching, so
      // a bare number string is what actually has a shot at matching one
      // of those real option texts.
      case "totalExperience":
        return typeof profile.totalExperienceYears === "number" && profile.totalExperienceYears > 0
          ? String(Math.round(profile.totalExperienceYears))
          : null;
      case "dateOfBirth":
        return profile.dob || null;
      // Confirmed real (Johns Hopkins APL's iCIMS form): a bare single
      // <input type="text" id="rcf2070"> labeled just "Certifications" —
      // not a repeated-entry section with its own Name/Issuer/Date
      // sub-fields (CERTIFICATION_FIELD_MATCHERS/fillCertifications is for
      // that shape). No FIELD_MATCHERS key covered this bare summary-style
      // field at all, so classify() always returned null and the field was
      // never even attempted, let alone recognized as an open-ended
      // question for the AI-fill pass to pick up.
      case "certifications":
        return profile.certifications?.length
          ? profile.certifications.map((c) => c.name).filter(Boolean).join(", ") || null
          : null;
      case "prefix":
        return profile.prefix || null;
      case "resumeText":
        return resumeRawText || null;
      case "accountUsername":
        return profile.accountEmail || null;
      case "accountPassword":
        return profile.accountPassword || null;
      case "citizenshipCountry":
        return profile.citizenshipCountry || null;
      case "expectedSalary":
        return profile.expectedSalary || null;
      case "noticePeriod":
        return profile.noticePeriod || null;
      default:
        return null;
    }
  }

  // Resume skills come categorized ({technical: [], soft: [], custom:
  // [{category, skills: []}]}) — flatten into one plain string array. Kept
  // client-side since the extension can't import the backend's
  // skillsHelper.js utility directly.
  function flattenSkills(skills) {
    if (!skills) return [];
    const flat = [
      ...(skills.technical || []),
      ...(skills.soft || []),
      ...((skills.custom || []).flatMap((c) => c.skills || [])),
    ];
    return flat.filter(Boolean);
  }

  // Date fields vary in expected format across sites (and even within one
  // site, native <input type="date"> vs. a masked text field). Formats the
  // ISO-ish value from the profile to match whichever this specific field
  // expects, rather than assuming one format works everywhere.
  function formatDateForField(field, isoLikeValue) {
    const date = new Date(isoLikeValue);
    if (Number.isNaN(date.getTime())) return null;

    const yyyy = String(date.getFullYear()).padStart(4, "0");
    const mm = String(date.getMonth() + 1).padStart(2, "0");
    const dd = String(date.getDate()).padStart(2, "0");

    // Native date inputs require exactly YYYY-MM-DD regardless of the
    // browser's/locale's display format.
    if (field.type === "date") return `${yyyy}-${mm}-${dd}`;
    if (field.type === "month") return `${yyyy}-${mm}`;

    const hint = normalize(field.getAttribute("placeholder") || "");
    // Month-year fields ("MM/YYYY", "mm-yyyy", "YYYY-MM", or a 7-char
    // maxlength) — confirmed real on Mattel/SmartRecruiters' experience
    // From/To, which take "08/2024". A day must never be added to these.
    const rawHint = (field.getAttribute("placeholder") || "").toLowerCase();
    const monthYearHint = /^(mm|m)\s*[/\-.]\s*(yyyy|yy)$|^(yyyy|yy)\s*[/\-.]\s*(mm|m)$/.test(rawHint.trim());
    if (monthYearHint || field.maxLength === 7) {
      const sep = rawHint.match(/[/\-.]/)?.[0] || "/";
      return /^y/.test(rawHint.trim()) ? `${yyyy}${sep}${mm}` : `${mm}${sep}${yyyy}`;
    }
    // Confirmed real, two bugs found while verifying this actually handles
    // all three real-world orderings (month-first, day-first, year-first):
    // 1. The year-first branch hardcoded a "-" separator regardless of what
    //    the field's own placeholder actually uses — a "yyyy/mm/dd" hint
    //    (slashes) would still get hyphens back. Detect the real separator
    //    instead of assuming one.
    // 2. The "day before month" check ran BEFORE the "year first" check, so
    //    a (rare but real) "yyyy-dd-mm" placeholder would match the
    //    day-first branch first and produce a wrong ordering entirely.
    //    Checking "is year first" up front, and only then whether day comes
    //    before month WITHIN that, fixes the priority.
    const separator = hint.match(/[/\-.]/)?.[0] || "/";
    const ddIndex = hint.indexOf("dd");
    const mmIndex = hint.indexOf("mm");
    const yyyyIndex = hint.indexOf("yyyy");

    if (yyyyIndex !== -1 && mmIndex !== -1 && yyyyIndex < mmIndex) {
      return ddIndex !== -1 && ddIndex < mmIndex
        ? `${yyyy}${separator}${dd}${separator}${mm}` // yyyy-dd-mm (rare)
        : `${yyyy}${separator}${mm}${separator}${dd}`; // yyyy-mm-dd (common)
    }
    if (ddIndex !== -1 && mmIndex !== -1 && ddIndex < mmIndex) {
      return `${dd}${separator}${mm}${separator}${yyyy}`;
    }
    // Default: MM/DD/YYYY — the most common format on US-facing ATS forms.
    return `${mm}${separator}${dd}${separator}${yyyy}`;
  }

  // Confirmed real (CATS One): a "Date Available" field showing an
  // mm/dd/yyyy-masked placeholder got queued for free-text AI answering
  // like any other unrecognized field, and the AI reasonably answered
  // "Immediately" — a sensible phrase for a HUMAN reading the question, but
  // not a valid value for a field that expects an actual calendar date.
  // Reuses formatDateForField's own detection (native type="date", or a
  // dd/mm/yyyy-shaped placeholder) so a date-shaped field is recognized the
  // same way whether we're about to WRITE a formatted date into it or, as
  // here, deciding it should never receive prose from the free-text AI
  // pass at all — there's no reliable way to turn "Immediately" into a
  // specific date without guessing, and guessing a start date is exactly
  // the kind of insert-a-value-we-don't-actually-have this file avoids
  // everywhere else.
  function isDateShapedField(field) {
    if (field.type === "date") return true;
    // A react-datepicker box (Ashby's "Pick date...") — its placeholder
    // carries no MM/DD/YYYY hint to detect, but the widget itself is a date.
    if (field.closest(".react-datepicker-wrapper") || field.classList.contains("ashby-application-form-input-date")) return true;
    const hint = normalize(field.getAttribute("placeholder") || "");
    return /\bmm\b.*\byyyy\b|\byyyy\b.*\bmm\b|\bdd\b.*\byyyy\b/.test(hint);
  }

  // Narrower than isDateShapedField — specifically a "when can you start"
  // question, not any date field in general (an "Anticipated Graduation
  // Date" or similar is also date-shaped but has nothing to do with today).
  // Scoped this tightly on purpose: "today" is only a defensible default
  // for THIS specific question, not a general stand-in for dates we don't
  // actually know.
  function isStartDateQuestion(normalizedQuestionText) {
    return (
      normalizedQuestionText.includes("date available") ||
      normalizedQuestionText.includes("available to start") ||
      // Confirmed real (evlo.ai): "What is the earliest date you are
      // available to WORK?" — same question, "work" instead of "start",
      // which none of the patterns above catch. Safe to add broadly since
      // this function only ever runs on a field isDateShapedField() already
      // confirmed is a real date input (see its one caller above) — a
      // Yes/No "are you available to work nights?" radio question can never
      // reach here regardless of wording.
      normalizedQuestionText.includes("available to work") ||
      normalizedQuestionText.includes("start date") ||
      normalizedQuestionText.includes("availability date") ||
      (normalizedQuestionText.includes("when") && normalizedQuestionText.includes("start"))
    );
  }

  // Confirmed real (CATS One): a native <input type="date"> renders its own
  // "mm/dd/yyyy" hint text in the browser itself (Chrome, US locale) —
  // visually identical to a masked/segmented TEXT field, but a completely
  // different input model underneath. A masked text field needs typing
  // simulated character-by-character so each keystroke hits its own JS mask
  // handler; a native date input has its own segment-by-segment
  // (month/day/year) keyboard interaction and doesn't accept raw characters
  // like "-" at all that way — typing an ISO value into one character by
  // character silently did nothing, leaving the field empty while the
  // sidebar wrongly reported success. A native date input just needs its
  // value set directly, the same as any other native form control.
  // Returns whether the field actually ended up holding a real date —
  // confirmed real (BambooHR's "Date Available" field): its masked
  // mm/dd/yyyy input's own mask handler can partially reject/mangle
  // simulated keystrokes instead of cleanly accepting or rejecting them —
  // typing "09/09/2026" character-by-character came out as "0m/dd/9yyy",
  // visibly broken (leftover placeholder letters mixed with real digits),
  // yet the caller still unconditionally reported success. A field the
  // sidebar already marked "done" gets no second look from the candidate,
  // so a false success here is worse than reporting nothing. A native
  // type="date" input has no such mask to corrupt — setNativeValue sets
  // it directly and that's authoritative.
  // Confirmed real (Paylocity's "Available to Start"): the widget's own
  // value handling mangled typed keystrokes into "0900-01-01/21/2026" — no
  // letters in it, so the old "no letters means fine" check reported success
  // on a visibly garbage date. A date now only counts as filled when it's
  // either the exact digits asked for or one clean three-part date.
  function looksLikeCleanDate(value) {
    return /^\d{1,4}[/.-]\d{1,2}[/.-]\d{1,4}$/.test((value || "").trim());
  }

  // Reverses formatDateForField's own ordering detection (same placeholder
  // rules) to get a plain yyyy-MM-dd back out of the formatted string.
  function isoFromFormattedDate(field, formatted) {
    const parts = (formatted.match(/\d+/g) || []).map((p) => p);
    if (parts.length !== 3) return null;
    const hint = normalize(field.getAttribute("placeholder") || "");
    const ddIndex = hint.indexOf("dd");
    const mmIndex = hint.indexOf("mm");
    const yyyyIndex = hint.indexOf("yyyy");
    let y, m, d;
    if (yyyyIndex !== -1 && mmIndex !== -1 && yyyyIndex < mmIndex) {
      [y, m, d] = ddIndex !== -1 && ddIndex < mmIndex ? [parts[0], parts[2], parts[1]] : parts;
    } else if (ddIndex !== -1 && mmIndex !== -1 && ddIndex < mmIndex) {
      [d, m, y] = parts;
    } else {
      [m, d, y] = parts;
    }
    return `${y.padStart(4, "0")}-${m.padStart(2, "0")}-${d.padStart(2, "0")}`;
  }

  // Confirmed real (Workable, a newly added job's Start date): the typed
  // "01/2021" didn't stick, and focusing the box opened a react-datepicker
  // MONTH picker with only a year heading ("2026") and ←/→ arrows — no year
  // <select> like the one fillMonthPickerDate drives. Step the year with the
  // arrows until the heading matches, then click the month. Only for an
  // "MM/YYYY" value; false if the popup or the month isn't there.
  async function pickFromYearHeaderMonthPicker(field, formattedValue) {
    const parts = /^(\d{2})\/(\d{4})$/.exec(formattedValue);
    if (!parts) return false;
    const month = Number(parts[1]) - 1;
    const year = Number(parts[2]);
    field.focus();
    field.click();
    await new Promise((resolve) => setTimeout(resolve, 400));
    // The popup inside this box's own block (Workable renders it 5 levels
    // up, beside the box) — the page-wide first one only as a fallback, so
    // another box's popup is never the one driven.
    // Confirmed real (Workable): Start and End sit side by side, so climbing
    // far enough reached the row holding BOTH — the End date then drove
    // the Start date's still-open popup and the fill hung. Stop at a block
    // holding any other input; a page-wide popup is used only when it
    // isn't another box's.
    const ownPicker = () => {
      let node = field.parentElement;
      for (let depth = 0; depth < 7 && node && node !== document.body; depth++, node = node.parentElement) {
        if (Array.from(node.querySelectorAll("input")).some((other) => other !== field)) break;
        const found = node.querySelector(".react-datepicker__monthPicker");
        if (found) return found.closest(".react-datepicker");
      }
      return null;
    };
    const ownerInputOf = (popup) => {
      for (let node = popup?.parentElement; node && node !== document.body; node = node.parentElement) {
        const input = node.querySelector("input");
        if (input) return input;
      }
      return null;
    };
    const pageWidePicker = () => {
      const popup = document.querySelector(".react-datepicker__monthPicker")?.closest(".react-datepicker");
      const owner = ownerInputOf(popup);
      return popup && (!owner || owner === field) ? popup : null;
    };
    const picker = () => ownPicker() || pageWidePicker();
    if (!picker()) {
      console.log("[DsAutoapply] month popup: didn't open");
      return null;
    }
    for (let step = 0; step < 60; step++) {
      const shown = Number((picker()?.querySelector(".react-datepicker-year-header")?.textContent || "").trim());
      if (!shown) {
        console.log("[DsAutoapply] month popup: no year heading");
        return false;
      }
      if (shown === year) break;
      const arrow = picker()?.querySelector(shown > year ? ".react-datepicker__navigation--previous" : ".react-datepicker__navigation--next");
      if (!arrow) {
        console.log("[DsAutoapply] month popup: no", shown > year ? "previous" : "next", "arrow (heading", shown, ")");
        return false;
      }
      arrow.click();
      // An arrow that doesn't move the heading would otherwise spin all
      // 60 steps — stop once it's clearly stuck. Polled for up to 1s, not
      // one fixed wait: a just-added job's popup can be slow to re-render.
      let after = shown;
      for (let poll = 0; poll < 10 && after === shown; poll++) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        after = Number((picker()?.querySelector(".react-datepicker-year-header")?.textContent || "").trim());
      }
      if (after === shown) {
        console.log("[DsAutoapply] month popup: arrow click didn't change the year (still", shown, ")");
        return false;
      }
    }
    const cell = picker()?.querySelector(`.react-datepicker__month-${month}`);
    if (!cell || cell.classList.contains("react-datepicker__month-text--disabled") || !(cell.getAttribute("aria-label") || "").includes(String(year))) return false;
    const opts = { bubbles: true, cancelable: true, view: window };
    cell.dispatchEvent(new MouseEvent("mousedown", opts));
    cell.dispatchEvent(new MouseEvent("mouseup", opts));
    cell.click();
    await new Promise((resolve) => setTimeout(resolve, 250));
    const ok = (field.value || "").replace(/\D/g, "") === formattedValue.replace(/\D/g, "");
    // Leave the box so its popup closes before the next date box opens its own.
    field.blur();
    field.dispatchEvent(new Event("blur", { bubbles: true }));
    console.log("[DsAutoapply] date picked from the month popup:", formattedValue, ok ? "(set)" : `(box shows "${field.value}")`);
    return ok;
  }

  // Workable's MM/YYYY box: clear it, type the date's digits one key at a
  // time (each with its key name — a key event without one is what threw
  // in the page's mask), press Enter, leave the box. True when it then
  // shows exactly those digits.
  async function typeDigitsThenEnter(field, formattedValue) {
    const digits = formattedValue.replace(/\D/g, "");
    if (!digits) return false;
    const setValue = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value").set;
    field.focus();
    field.click();
    setValue.call(field, "");
    field.dispatchEvent(new Event("input", { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 150));
    for (const ch of digits) {
      field.dispatchEvent(new KeyboardEvent("keydown", { key: ch, bubbles: true }));
      setValue.call(field, (field.value || "") + ch);
      field.dispatchEvent(new InputEvent("input", { data: ch, inputType: "insertText", bubbles: true }));
      field.dispatchEvent(new KeyboardEvent("keyup", { key: ch, bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    const enter = { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true };
    field.dispatchEvent(new KeyboardEvent("keydown", enter));
    field.dispatchEvent(new KeyboardEvent("keyup", enter));
    await new Promise((resolve) => setTimeout(resolve, 300));
    field.blur();
    field.dispatchEvent(new Event("blur", { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 200));
    const ok = (field.value || "").replace(/\D/g, "") === digits;
    console.log("[DsAutoapply] Workable date typed as digits + Enter:", digits, ok ? `-> "${field.value}" (set)` : `-> box shows "${field.value}" — trying the month popup`);
    return ok;
  }

  async function fillDateField(field, formattedValue) {
    if (field.type === "date") {
      setNativeValue(field, formattedValue);
      return true;
    }

    const wantedDigits = formattedValue.replace(/\D/g, "");
    const holdsWantedDate = () => {
      const current = field.value || "";
      return current.replace(/\D/g, "") === wantedDigits || looksLikeCleanDate(current);
    };

    // Confirmed real (BambooHR's "Date Available" field): its live input
    // mask mangled character-by-character keystrokes into a garbled mix of
    // digits and leftover placeholder letters ("0m/dd/9yyy") instead of
    // cleanly accepting or rejecting them. Setting the whole value in one
    // native-setter + input event (closer to a real paste) lets the mask
    // re-derive its own formatting from the complete string at once,
    // instead of tracking a rapid sequence of individual keystrokes —
    // tried first since it's less likely to desync a mask's own caret
    // tracking; typeCharacterByCharacter (needed by masks that only react
    // to real per-keystroke events) is the fallback, not the first attempt.
    // Confirmed real (Workable's MM/YYYY Start/End date): setNativeValue's
    // bare keydown/keyup/change turned "01/2025" into "01/2026" and threw
    // in the page's own script ("reading 'slice'"), while just focus + set
    // + input + blur (tested live) kept "01/2025". Tried first there only.
    // Picking from the box's own month popup goes first there — tested
    // live: it put "01/2021" in a newly added job's box that the typed
    // value didn't stick in. Typing is the fallback.
    if (/(^|\.)workable\.com$/.test(location.hostname)) {
      // The user's own way, first: type just the digits ("012021") key by
      // key like a person, then Enter — tested live, the box formatted it
      // to "01/2021" itself with no page error.
      if (await typeDigitsThenEnter(field, formattedValue)) return true;
      const picked = await pickFromYearHeaderMonthPicker(field, formattedValue);
      if (picked) return true;
      // The popup opened but couldn't reach the date: typing after that is
      // what left a wrong date ("05/2026" for 01/2021) — leave it empty
      // instead. Typing is only for a box whose popup never opened.
      if (picked === false) {
        field.blur();
        field.dispatchEvent(new Event("blur", { bubbles: true }));
        console.log("[DsAutoapply] Workable date: month popup couldn't reach", formattedValue, "— left for the user");
        return false;
      }
      console.log("[DsAutoapply] Workable date: month popup didn't open for", formattedValue, "— typing it instead");
      const setValue = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value").set;
      field.focus();
      setValue.call(field, formattedValue);
      field.dispatchEvent(new Event("input", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 300));
      field.blur();
      field.dispatchEvent(new Event("blur", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 200));
      if (field.value === formattedValue) return true;
      // The remaining approaches below (bare key events, per-character
      // typing, ISO) are what crash Workable's own date mask ("reading
      // 'slice'") and froze the page ("not responding") — stop here, close
      // the popup, and leave the date for the user. Closed by leaving the
      // box, never Escape or a page click: Escape reached Workable's form
      // and closed the whole application (back to the job's Apply button).
      field.blur();
      field.dispatchEvent(new Event("blur", { bubbles: true }));
      console.log("[DsAutoapply] Workable date: typed", formattedValue, "didn't stick either (box shows", JSON.stringify(field.value), ") — left for the user");
      return false;
    }
    setNativeValue(field, formattedValue);
    await new Promise((resolve) => setTimeout(resolve, 100));
    if (field.value === formattedValue) return true;

    typeCharacterByCharacter(field, formattedValue);
    await new Promise((resolve) => setTimeout(resolve, 100));
    if (holdsWantedDate()) return true;

    // Some date widgets (the console showed Paylocity's complaining that the
    // value "does not conform to the required format, yyyy-MM-dd") only
    // accept an ISO string handed to them whole — one last attempt that way.
    const iso = isoFromFormattedDate(field, formattedValue);
    if (iso) {
      setNativeValue(field, "");
      setNativeValue(field, iso);
      await new Promise((resolve) => setTimeout(resolve, 150));
      if (holdsWantedDate()) return true;
    }

    // None of the approaches produced a clean result — leave the field empty
    // rather than a half-typed, visibly broken mix of digits and leftover
    // mask placeholder letters, which reads as real (wrong) data instead
    // of an obviously still-unfilled field.
    setNativeValue(field, "");
    return false;
  }

  // react-datepicker (confirmed real: RTX's Phenom-based Experience/
  // Education "From"/"To" fields) renders a plain type="text" <input>
  // wrapped in .react-datepicker-wrapper — nothing in its own markup marks
  // it as date-shaped (no placeholder, no type="date"), so without this
  // check it fell through to the generic plain-text branch in
  // fillStructuredField, which typed the raw unformatted ISO value
  // (e.g. "2020-01-01T00:00:00.000Z") straight in.
  function isReactDatePickerField(field) {
    return Boolean(field.closest(".react-datepicker-wrapper"));
  }

  // Confirmed real via actual open-calendar HTML: this specific
  // react-datepicker instance is configured as a MONTH picker (no day
  // grid at all — .react-datepicker__monthPicker), and doesn't parse typed
  // text into a date at all. Focusing it just opens the calendar showing
  // today; nothing typed afterward changes what's selected, so
  // formatDateForField + typeCharacterByCharacter (which works for masked
  // segmented inputs elsewhere) does nothing here. It has to be driven the
  // way a real user would: the year <select class="range-select"> (its
  // prev/next buttons are mislabeled "Previous/Next Month" but actually
  // step the YEAR in this mode) to reach the target year, then a real
  // click on the matching .react-datepicker__month-N cell (N=0 for
  // January .. 11 for December). Returns false — instead of guessing at a
  // day-grid calendar's different DOM shape with no evidence it even
  // exists here — so the caller can fall back to the typing path, which
  // still might be right for some other site's differently-configured
  // react-datepicker.
  async function fillMonthPickerDate(field, date) {
    field.focus();
    field.dispatchEvent(new Event("focus", { bubbles: true, composed: true }));
    await new Promise((resolve) => setTimeout(resolve, 150));

    const monthPicker = document.querySelector(".react-datepicker__monthPicker");
    if (!monthPicker) return false;

    const container = monthPicker.closest(".react-datepicker__month-container") || monthPicker.parentElement;
    const yearSelect = container?.querySelector("select.range-select");
    const targetYear = String(date.getFullYear());
    if (yearSelect && yearSelect.value !== targetYear) {
      const hasYear = Array.from(yearSelect.options).some((o) => o.value === targetYear);
      if (!hasYear) return false;
      // NOT setNativeValue — it blurs the field at the end, which closes
      // this whole popup before the month cell below can be clicked
      // (confirmed real: the year briefly changed then the calendar reset
      // to today, same as if nothing had happened at all). Choosing a
      // year from this dropdown shouldn't blur/dismiss the popup any more
      // than a real user opening the native <select> and picking one would.
      const descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(yearSelect), "value");
      descriptor.set.call(yearSelect, targetYear);
      yearSelect.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
      await new Promise((resolve) => setTimeout(resolve, 150));
    }

    const refreshedPicker = document.querySelector(".react-datepicker__monthPicker");
    const monthCell = refreshedPicker?.querySelector(`.react-datepicker__month-${date.getMonth()}`);
    if (!monthCell || monthCell.classList.contains("react-datepicker__month-text--disabled")) return false;

    const opts = { bubbles: true, cancelable: true, view: window };
    monthCell.dispatchEvent(new MouseEvent("mousedown", opts));
    monthCell.dispatchEvent(new MouseEvent("mouseup", opts));
    monthCell.click();
    await new Promise((resolve) => setTimeout(resolve, 150));
    return Boolean(field.value);
  }

  // Sets the value via the native property setter and dispatches real
  // focus/input/change/keydown/blur events — mimics an actual user
  // interaction (click in, type, click away) rather than a silent value
  // swap. The focus/blur pair matters as much as input/change: many
  // React-based form libraries (Workday included) only run real field
  // validation on blur, so a fill that never blurs can leave the field
  // showing the right value while the form's internal state still treats
  // it as invalid/untouched — which silently blocks submission with no
  // visible error (confirmed on Workday's Create Account form).
  function setNativeValue(field, value) {
    const proto = Object.getPrototypeOf(field);
    const descriptor = Object.getOwnPropertyDescriptor(proto, "value");

    field.focus();
    field.dispatchEvent(new Event("focus", { bubbles: true, composed: true }));
    descriptor.set.call(field, value);

    field.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    field.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
    field.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, composed: true }));
    field.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true, composed: true }));

    field.blur();
    field.dispatchEvent(new Event("blur", { bubbles: true, composed: true }));
    field.dispatchEvent(new Event("focusout", { bubbles: true, composed: true }));

    // Confirmed real (RTX's Phenom-based application form): this bulk
    // native-setter-plus-dispatched-events approach silently failed on
    // plain text inputs there specifically — field.value read back empty
    // right after, while every caller had no way to know and reported
    // "filled" regardless (a real, separate bug this also fixes: the return
    // value below lets callers report what actually happened instead of
    // assuming success). Re-typing character-by-character is a genuine
    // simulated keystroke sequence (real InputEvents with data/inputType),
    // which some frameworks only recognize as legitimate user input — kept
    // as a fallback, not the default, since it's slower and the bulk
    // approach already works correctly on every other site this was tested
    // against.
    if (field.value !== value) {
      typeCharacterByCharacter(field, value);
    }
    return field.value === value;
  }

  // Types a string into a field character-by-character, WITHOUT wrapping it
  // in focus/blur — callers that need to type multiple separate strings into
  // the same field in one sitting (e.g. tag-input skills, one skill per
  // Enter) use this directly so the field doesn't lose focus between each.
  // `clearFirst` resets the field's own value before typing (not needed
  // between skills in a tag input, where each committed chip empties it).
  function typeStringInto(field, value, { clearFirst = true } = {}) {
    const proto = Object.getPrototypeOf(field);
    const descriptor = Object.getOwnPropertyDescriptor(proto, "value");

    if (clearFirst) {
      descriptor.set.call(field, "");
      field.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    }

    // composed: true on every event — confirmed real (Mattel/SmartRecruiters
    // Confirm email + flatpickr From/To): the input lives in a shadow root
    // and the form framework listens on the host, so non-composed key/input
    // events never reached it. Typing with composed events is what stuck in
    // the live console test.
    for (const char of value) {
      field.dispatchEvent(new KeyboardEvent("keydown", { key: char, bubbles: true, composed: true }));
      const current = field.value || "";
      descriptor.set.call(field, current + char);
      field.dispatchEvent(
        typeof InputEvent === "function"
          ? new InputEvent("input", { data: char, inputType: "insertText", bubbles: true, composed: true })
          : new Event("input", { bubbles: true, composed: true })
      );
      field.dispatchEvent(new KeyboardEvent("keyup", { key: char, bubbles: true, composed: true }));
    }
  }

  function dispatchEnterKey(field) {
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true }));
    field.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", code: "Enter", bubbles: true }));
  }

  // Masked/segmented inputs (date-of-birth fields built from separate
  // MM/DD/YYYY segments that just look like one box) maintain their own
  // internal state per keystroke — they don't read the full `.value` you
  // hand them, only individual characters as they arrive. Setting the whole
  // string at once (like setNativeValue does) bypasses that entirely and
  // produces garbage (confirmed: got "10/10/0010" for a real DOB). This
  // simulates actual character-by-character typing instead.
  // Whether the field itself says what date format it wants (native
  // date/month type, a format placeholder, or a date-sized maxlength).
  function hasDateFormatHint(field) {
    if (field.type === "date" || field.type === "month") return true;
    if (/(mm|dd|yyyy|yy)/i.test(field.getAttribute("placeholder") || "")) return true;
    return field.maxLength === 7 || field.maxLength === 10;
  }

  // Types a date in the format the field asks for; when it gives no hint
  // at all (Mattel/SmartRecruiters' flatpickr "Pick a date"), tries
  // month-year first, reads the value back, and falls back to a full
  // MM/DD/YYYY date if the widget rejected or cleared it. Returns the value
  // that stuck, or null.
  async function typeDateWithFormatFallback(field, isoDate) {
    const date = new Date(isoDate);
    if (Number.isNaN(date.getTime())) return null;
    const mm = String(date.getMonth() + 1).padStart(2, "0");
    const dd = String(date.getDate()).padStart(2, "0");
    const yyyy = String(date.getFullYear());
    const attempts = hasDateFormatHint(field)
      ? [formatDateForField(field, isoDate)]
      : [`${mm}/${yyyy}`, `${mm}/${dd}/${yyyy}`];
    for (const attempt of attempts) {
      if (!attempt) continue;
      typeCharacterByCharacter(field, attempt);
      await new Promise((resolve) => setTimeout(resolve, 400));
      if ((field.value || "").includes(yyyy)) return field.value;
      typeStringInto(field, "");
    }
    return null;
  }

  // A text box's character limit: its own maxlength, else a limit the page
  // states next to it. Confirmed real (Bose's Workday "Type to Add Skills"
  // textarea): no maxlength, but "Please do not enter more than 2000
  // characters." appeared under it once a 2000+ character answer went in.
  function characterLimitFor(field) {
    if (field.maxLength > 0 && field.maxLength < 100000) return field.maxLength;
    const block = field.closest('[data-automation-id^="formField"], fieldset, .form-group, .field') || field.parentElement?.parentElement;
    const text = (block?.innerText || "").replace(/\s+/g, " ");
    const match =
      text.match(/\b(?:more than|max(?:imum)?(?: of)?|up to|limit(?:ed)? to|no more than|at most|exceed)\s*([\d,]{2,7})\s*char/i) ||
      text.match(/\b([\d,]{2,7})\s*char(?:acter)?s?\s*(?:max|maximum|limit|or less|or fewer)/i);
    const limit = match ? Number(match[1].replace(/,/g, "")) : 0;
    return limit >= 10 ? limit : 0;
  }

  // Shortens text to fit a limit at the last comma/sentence/space boundary,
  // never mid-word (or mid-skill in a comma list).
  function fitTextToLimit(text, limit) {
    if (!limit || !text || text.length <= limit) return text;
    const cut = text.slice(0, limit);
    const boundary = Math.max(cut.lastIndexOf(", "), cut.lastIndexOf(". "), cut.lastIndexOf("\n"), cut.lastIndexOf("; "));
    const end = boundary >= limit * 0.6 ? boundary + (cut[boundary] === "." ? 1 : 0) : cut.lastIndexOf(" ") > limit * 0.6 ? cut.lastIndexOf(" ") : limit;
    return cut.slice(0, end).replace(/[\s,;]+$/, "");
  }

  // After typing: if the page now states a limit the text exceeds, cut the
  // text to fit and set it again. Returns the value the box ends up with.
  async function enforceCharacterLimit(field) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    const limit = characterLimitFor(field);
    const value = field.value || "";
    if (!limit || value.length <= limit) return value;
    const fitted = fitTextToLimit(value, limit);
    console.log("[DsAutoapply] text was", value.length, "characters; the field allows", limit, "— shortened to", fitted.length);
    setNativeValue(field, fitted);
    await new Promise((resolve) => setTimeout(resolve, 150));
    return field.value || "";
  }

  function typeCharacterByCharacter(field, value) {
    field.focus();
    field.dispatchEvent(new Event("focus", { bubbles: true, composed: true }));

    typeStringInto(field, value);

    field.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
    field.blur();
    field.dispatchEvent(new Event("blur", { bubbles: true, composed: true }));
    field.dispatchEvent(new Event("focusout", { bubbles: true, composed: true }));
  }

  // Looks up the resume's file URL fresh, on-demand — not pre-fetched once
  // at page load and cached for however long it takes to reach the actual
  // upload step. Confirmed real reliability issue: a multi-step ATS
  // form can take several pages/minutes to reach the resume field, and
  // fetching the URL only once at init() time meant attaching it later
  // depended on that value still being good far downstream. Fetching right
  // when the field is actually found means every attempt gets a current
  // lookup, not a stale one. Still cached after a successful fetch so the
  // sidebar's manual-download-link and any later attempt on the same page
  // don't redo the same network round trip.
  // Falls back to the candidate's saved master resume (GET
  // /candidates/:candidateId/master-resume) when there's no job-specific
  // resume. Our endpoints return the plain object directly (no
  // {data: {data: {...}}} envelope).
  async function getMasterResumeFallback(candidateId) {
    const result = await sendMessage({ type: "API_FETCH", path: `/api/v1/candidates/${candidateId}/master-resume` });
    console.log("[DsAutoapply] master resume fallback fetch result:", result);
    if (!result?.ok) return { fileUrl: null, fileName: null, skills: [], rawText: null };
    return {
      fileUrl: result.data?.downloadUrl || null,
      fileName: result.data?.resume?.fileName || null,
      skills: flattenSkills(result.data?.resume?.parsedData?.skills),
      rawText: result.data?.resume?.parsedText || null,
    };
  }

  // getResumeFileUrl() caches on resumeFileUrl and skips straight past
  // resumeSkills once that's set (see its own guard below) — fine as long
  // as both were populated together on the one call that mattered, but
  // confirmed real (RTX/Phenom multi-step form): the Skills field can be
  // reached on a later SPA step than whichever step's fill pass first
  // resolved resumeFileUrl, and by then this cache guard means resumeSkills
  // never gets a second chance even though the resume-version data was
  // always there. Bypasses the cache and re-fetches skills specifically,
  // as a last resort right before fillSkillsField would otherwise give up.
  async function refetchResumeSkills() {
    if (pendingHandoff?.resumeVersionId) {
      const resumeResult = await sendMessage({
        type: "API_FETCH",
        path: `/api/v1/resume-versions/${pendingHandoff.resumeVersionId}`,
      });
      console.log("[DsAutoapply] skills late-refetch (resume version) result:", resumeResult);
      const skills = resumeResult?.ok ? flattenSkills(resumeResult.data?.version?.structuredContent?.skills) : [];
      if (skills.length) return skills;
    }
    if (pendingHandoff?.candidateId) {
      const fallback = await getMasterResumeFallback(pendingHandoff.candidateId);
      console.log("[DsAutoapply] skills late-refetch (master resume fallback) skills:", fallback.skills);
      if (fallback.skills.length) return fallback.skills;
    }
    return [];
  }

  // Confirmed real (a BrassRing portal, after a long testing session):
  // getSignedDownloadUrl signs resume URLs with a 15-minute lifetime, but
  // this function caches whatever it first resolves for as long as the
  // tab stays open — a long multi-step application (or just a slow
  // candidate) can easily outlast that, leaving attachResumeFile silently
  // stuck retrying an expired URL with no way to recover. forceRefresh
  // discards the cache and re-resolves a fresh one; see its one caller in
  // attachResumeFile for when that's actually warranted (a 400/403 from
  // the storage host, not just "no file input found yet").
  async function getResumeFileUrl(forceRefresh = false) {
    if (resumeFileUrl && !forceRefresh) return resumeFileUrl;
    if (forceRefresh) resumeFileUrl = null;

    if (pendingHandoff?.resumeVersionId) {
      const resumeResult = await sendMessage({
        type: "API_FETCH",
        path: `/api/v1/resume-versions/${pendingHandoff.resumeVersionId}`,
      });
      console.log("[DsAutoapply] on-demand resume version fetch result:", resumeResult);
      if (resumeResult?.ok) {
        resumeFileUrl = resumeResult.data?.downloadUrl || null;
        resumeFileName = resumeResult.data?.version?.fileName || null;
        resumeSkills = flattenSkills(resumeResult.data?.version?.structuredContent?.skills);
        resumeCoverLetter = resumeResult.data?.version?.coverLetter || null;
        resumeRawText = resumeResult.data?.version?.content || null;
      }
    }

    if (!resumeFileUrl && pendingHandoff?.candidateId) {
      const fallback = await getMasterResumeFallback(pendingHandoff.candidateId);
      resumeFileUrl = fallback.fileUrl;
      if (resumeFileUrl) {
        resumeFileName = fallback.fileName;
        resumeIsFallbackPrimary = true;
        if (!resumeSkills.length) resumeSkills = fallback.skills;
        if (!resumeRawText) resumeRawText = fallback.rawText;
        console.log("[DsAutoapply] no job-specific resume version available — using master resume as fallback:", resumeFileUrl);
      }
    }

    return resumeFileUrl;
  }

  // Best-effort auto-attach via a simulated drop. Browsers block scripts
  // from assigning `.files` directly, so we fake a drop event instead. Some
  // sites' file inputs reject this — that's the caller's cue to fall back
  // to a manual "download and attach" prompt.
  // Returns { attached, fileMissing } instead of a bare boolean — confirmed
  // real (a BrassRing portal): a 404/NoSuchKey from the storage host means
  // the file was never actually uploaded (or was deleted) even though a
  // ResumeVersion record still points at it, which is a completely
  // different situation from "the site rejected the simulated file
  // assignment." The caller's manual "download it here" fallback link
  // reuses this SAME broken URL — pointing the candidate at it when the
  // file is confirmed missing would just hand them a second dead link, so
  // that case needs its own message instead (see fillField's resume
  // branch).
  async function attachResumeFile(input) {
    let fileUrl = await getResumeFileUrl();
    if (!fileUrl) return { attached: false, fileMissing: false };

    // Confirmed real (evlo.ai): every generated resume is a .docx (see the
    // comment below), but some ATS upload fields declare accept=".pdf" and
    // reject anything else outright — the site showed "Invalid file type.
    // Please upload pdf files only." even though the simulated drop itself
    // "succeeded." Rather than only switching formats for fields that
    // visibly demand it, always attach the PDF export when a job-specific
    // resume version is available — a PDF opens the same everywhere a docx
    // does, so there's no downside to preferring it universally. Falls
    // through to the docx path below on any failure (network issue, or no
    // resumeVersionId at all — the master-resume fallback has no PDF
    // export) rather than giving up.
    if (pendingHandoff?.resumeVersionId) {
      try {
        const pdfResult = await sendMessage({
          type: "API_FETCH_FILE",
          path: `/api/v1/resume-versions/${pendingHandoff.resumeVersionId}/pdf`,
        });
        if (pdfResult?.ok) {
          const pdfBlob = await (await fetch(pdfResult.dataUrl)).blob();
          const pdfFileName = (resumeFileName || "resume.pdf").replace(/\.docx?$/i, ".pdf");
          const pdfFile = new File([pdfBlob], pdfFileName, { type: "application/pdf" });
          const pdfDataTransfer = new DataTransfer();
          pdfDataTransfer.items.add(pdfFile);
          input.files = pdfDataTransfer.files;
          // Confirmed real (evlo.ai): checked AFTER dispatch, not before —
          // this site's react-dropzone-style widget reads the file in its
          // own change handler and then clears the native input's .files
          // back to empty synchronously (so it can accept the same filename
          // again later), which made a fully successful attach read as
          // input.files.length === 0 right after dispatchEvent() returned.
          // Confirmed via console: the site's own pipeline logged
          // "Starting to process file: ...pdf" and "Resume validation
          // successful" for an attach this code was reporting as failed.
          // Checking right after assignment instead reflects what this
          // check actually exists for — whether the browser accepted the
          // simulated drop at all (some sites' inputs reject it outright) —
          // not whatever a framework does with it afterward.
          const pdfAssigned = input.files.length > 0;
          input.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
          if (pdfAssigned) return { attached: true, fileMissing: false };
        } else {
          console.warn("DsAutoapply Autofill: PDF resume export failed, falling back to the original file", pdfResult);
        }
      } catch (error) {
        console.warn("DsAutoapply Autofill: PDF resume attach failed, falling back to the original file", error);
      }
    }

    try {
      // Fetching the file directly here would run in this page's origin
      // (e.g. barclays.wd3.myworkdayjobs.com) and get blocked by Firebase
      // Storage's CORS policy, which doesn't allow arbitrary third-party
      // origins. The background service worker fetches it instead, where
      // declared host_permissions bypass CORS, and hands it back as a data
      // URL (safe to pass through chrome.runtime.sendMessage).
      let fetchResult = await sendMessage({ type: "FETCH_FILE_AS_DATA_URL", url: fileUrl });
      // Confirmed real: a 15-minute-old signed URL, still cached from
      // earlier in a long-running application, comes back as a 400/403
      // from the storage host — a stale signature, not a real failure.
      // Discarding the cache and resolving one fresh URL recovers this
      // automatically instead of leaving the candidate stuck until they
      // manually reload the page.
      if (!fetchResult?.ok && (fetchResult?.status === 400 || fetchResult?.status === 403)) {
        console.warn("DsAutoapply Autofill: resume URL looks expired, fetching a fresh one and retrying once", fetchResult);
        fileUrl = await getResumeFileUrl(true);
        if (fileUrl) fetchResult = await sendMessage({ type: "FETCH_FILE_AS_DATA_URL", url: fileUrl });
      }
      if (!fetchResult?.ok) {
        console.warn("DsAutoapply Autofill: resume fetch via background failed", fetchResult);
        return { attached: false, fileMissing: fetchResult?.status === 404 };
      }

      const blob = await (await fetch(fetchResult.dataUrl)).blob();
      // Confirmed real: this used to hardcode "resume.pdf" / "application/
      // pdf" regardless of what the actual file was — every resume here is
      // a .docx (see optimization.worker.js's fileName pattern:
      // "FirstName-LastName-Company-vN.docx"), so the ATS was receiving a
      // real docx's bytes mislabeled as a PDF. blob.type is the actual
      // Content-Type the file was served with (preserved end-to-end through
      // the background fetch's data: URL), and resumeFileName is the real
      // "Divya-I-Zelis-v1.docx"-style name — both now used as-is instead of
      // a generic placeholder.
      const file = new File([blob], resumeFileName || "resume.docx", {
        type: blob.type || "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      });
      const dataTransfer = new DataTransfer();
      dataTransfer.items.add(file);
      input.files = dataTransfer.files;
      // Same false-negative this file's PDF branch above hit and documents
      // in detail — checked before dispatch, not after, since some sites'
      // own change handlers clear .files back to empty as part of normal
      // handling, which isn't a failure.
      const assigned = input.files.length > 0;
      input.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
      return { attached: assigned, fileMissing: false };
    } catch (error) {
      console.warn("DsAutoapply Autofill: resume auto-attach failed", error);
      return { attached: false, fileMissing: false };
    }
  }

  // Attaches the cover letter generated with this job's resume version
  // (rendered as a PDF by GET /resume-versions/:id/cover-letter/pdf) into a
  // "Cover Letter" upload field — confirmed real gap (University of
  // Phoenix's Avature form): the field was always left for manual upload
  // even though every optimized version already carries a letter. Only a
  // job-specific version has one; the master-resume fallback never does.
  // Returns a human-readable reason when it can't, for the sidebar.
  async function attachCoverLetterFile(input) {
    if (!pendingHandoff?.resumeVersionId) {
      return { attached: false, reason: "No job-specific resume picked, so there's no cover letter to attach — attach manually" };
    }
    const accept = (input.getAttribute("accept") || "").toLowerCase();
    if (accept && !/pdf|\*/.test(accept)) {
      return { attached: false, reason: `This upload doesn't accept PDFs (${accept}) — attach manually` };
    }
    try {
      const result = await sendMessage({
        type: "API_FETCH_FILE",
        path: `/api/v1/resume-versions/${pendingHandoff.resumeVersionId}/cover-letter/pdf`,
      });
      if (!result?.ok) {
        console.warn("[DsAutoapply] cover letter PDF fetch failed", result);
        return {
          attached: false,
          reason:
            result?.status === 404
              ? "This resume version has no cover letter — attach manually"
              : "Couldn't fetch the cover letter — attach manually",
        };
      }
      const blob = await (await fetch(result.dataUrl)).blob();
      const baseName = (resumeFileName || "resume").replace(/\.(docx?|pdf)$/i, "");
      const file = new File([blob], `${baseName}_Cover_Letter.pdf`, { type: "application/pdf" });
      const attachTo = (target) => {
        const dataTransfer = new DataTransfer();
        dataTransfer.items.add(file);
        target.files = dataTransfer.files;
        // Checked before dispatch, for the same reason as attachResumeFile.
        const ok = target.files.length > 0;
        target.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
        return ok;
      };
      const assigned = attachTo(input);
      // Confirmed real (Rippling): the attach succeeded, then the site's own
      // résumé parse finished seconds later and re-populated the whole form
      // from the parsed résumé, wiping the cover letter. Re-check once after
      // a delay: if the upload (or the fresh element that replaced it) is
      // empty and its block doesn't show our file name, attach again.
      if (assigned) {
        const signature = fieldSignature(input);
        // Twice: a slow parse can land after the first check.
        for (const delay of [6000, 15000]) {
          setTimeout(() => {
            const live = input.isConnected
              ? input
              : deepQueryAll(document, 'input[type="file"]').find((f) => fieldSignature(f) === signature);
            if (!live) return;
            const block = live.closest('[data-testid="field"], fieldset, .form-field') || live.parentElement?.parentElement?.parentElement;
            const shown = (block?.textContent || "").includes(file.name);
            if (!shown && (live !== input || live.files.length === 0)) {
              console.log(`[DsAutoapply] cover letter was cleared after attaching (site re-render) — re-attaching (${delay / 1000}s check)`);
              attachTo(live);
            }
          }, delay);
        }
      }
      return assigned
        ? { attached: true }
        : { attached: false, reason: "The site refused the file — attach manually" };
    } catch (error) {
      console.warn("[DsAutoapply] cover letter attach failed", error);
      return { attached: false, reason: "Couldn't attach the cover letter — attach manually" };
    }
  }

  // Some ATS platforms (confirmed real: SAP SuccessFactors) build their
  // resume-upload UI entirely out of <div>/<span> elements with no
  // <input type="file"> in the DOM at all until a click creates one —
  // often followed immediately by the native OS file picker, which no
  // script (ours included) can drive; that's a real browser security
  // boundary, not something to work around. Without this check, a page
  // like that produces total silence in the sidebar — no "filled," no
  // "skipped," nothing — which reads as the extension having missed the
  // field rather than the field being genuinely out of reach. Runs once:
  // if the whole scan never touched a real file input anywhere, but the
  // page has a short "Resume"/"CV"-labeled element (the field's own
  // label, not prose that happens to mention the word), say so plainly and
  // point at the manual-download fallback already built for this exact
  // "couldn't auto-attach" case.
  // Confirmed real (Seagate's SAP SuccessFactors "My Documents"): "Upload a
  // Resume" / "Attach a Cover Letter" are tiles with no file input until
  // one is clicked — the click opens a small "Select a source for your file
  // upload" callout (role="dialog") holding a real <input type="file"
  // class="fileUpload"> under "Upload from Device". Click the tile (then its
  // "+" if that alone didn't open it), wait for that input, attach to it.
  // Returns the attach function's result, or null when there's no tile or
  // the callout never offered an input.
  async function attachViaUploadTile(tileText, attach) {
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const label = deepQueryAll(document, "div, span, a, button, h3, h4, p")
      .filter((el) => isVisible(el) && tileText.test(normalize(el.textContent || "")) && normalize(el.textContent || "").length < 40)
      .sort((a, b) => (a.textContent || "").length - (b.textContent || "").length)[0];
    if (!label) return null;
    const before = new Set(deepQueryAll(document, 'input[type="file"]'));
    const findNewInput = () =>
      deepQueryAll(document, 'input[type="file"]').find((i) => !before.has(i) && i.closest('[role="dialog"]')) ||
      deepQueryAll(document, 'input[type="file"]').find((i) => !before.has(i));
    // The tile's own card: the nearest ancestor that also holds a separate
    // clickable control (the "+" bar under the title).
    // Confirmed real (Seagate): the first role="button" in the tile is a
    // HIDDEN "download" label — the one that opens the callout is the
    // visible "+" icon (<span role="button" class="... glyphicon-plus-sign
    // addAttachments">). Visible controls only, the "+"/add icon first.
    let card = label;
    const controlsIn = (node) => [...node.querySelectorAll('button, [role="button"], a[href], [tabindex="0"]')].filter((el) => el !== label && isVisible(el));
    for (let i = 0; i < 4 && card.parentElement; i++) {
      card = card.parentElement;
      if (controlsIn(card).length) break;
    }
    const controls = controlsIn(card);
    const addIcon = controls.find((el) => /\b(add|plus)/i.test(`${el.className} ${el.getAttribute("aria-label") || ""} ${el.id}`)) || controls[0];
    const targets = [addIcon, label].filter(Boolean);
    for (const target of targets) {
      for (const type of ["mousedown", "mouseup", "click"]) {
        target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, composed: true, view: window }));
      }
      for (let i = 0; i < 15; i++) {
        await sleep(150);
        const input = findNewInput();
        if (input) {
          console.log("[DsAutoapply] upload tile opened a file input:", normalize(label.textContent));
          return attach(input);
        }
      }
    }
    console.log("[DsAutoapply] upload tile found but no file input appeared after clicking:", normalize(label.textContent));
    return null;
  }

  // Confirmed real (Seagate's SAP SuccessFactors, tested live): uploading
  // through the tile makes SAP parse the résumé and RELOAD the page,
  // rebuilding the form from the parse — everything filled before it is
  // lost. So tiles are uploaded FIRST, one per page load, before any
  // filling; after the reload the tile shows the file name instead of
  // "Upload a Resume", so it isn't uploaded again and the next tile (or the
  // fill itself) goes ahead. A per-tab cap guards against a site that keeps
  // the tile empty and reloads anyway.
  const RESUME_TILE_TEXT = /^(upload|attach|add) (a |your )?(resume|cv|resume cv)$/;
  const COVER_TILE_TEXT = /^(upload|attach|add) (a |your )?cover letter$/;
  const TILE_UPLOAD_CAP_KEY = `dsautoapply-tile-uploads:${location.hostname}`;
  function tileUploadsSoFar() {
    try {
      return Number(sessionStorage.getItem(TILE_UPLOAD_CAP_KEY) || 0);
    } catch {
      return 0;
    }
  }
  function countTileUpload() {
    try {
      sessionStorage.setItem(TILE_UPLOAD_CAP_KEY, String(tileUploadsSoFar() + 1));
    } catch {
      // Storage blocked — the in-memory one-per-load guard still applies.
    }
  }

  let uploadTilesTried = false;
  // Uploads at most ONE waiting tile (résumé first, then cover letter).
  // Returns true when something was attached — the caller then waits for
  // the site's reload instead of filling a form that's about to be rebuilt.
  async function tryUploadTiles() {
    if (uploadTilesTried) return false;
    uploadTilesTried = true;
    if (tileUploadsSoFar() >= 4) {
      console.log("[DsAutoapply] upload tiles: already uploaded", tileUploadsSoFar(), "times in this tab — not uploading again");
      return false;
    }
    const resumeResult = await attachViaUploadTile(RESUME_TILE_TEXT, attachResumeFile);
    if (resumeResult) {
      const attached = !!resumeResult.attached;
      recordResult(attached ? "filled" : "skipped", "Resume/CV", attached ? "Attached (through the Upload a Resume tile)" : "Opened the upload, but the site refused the file — use the download link below");
      if (attached) {
        resumeFileInputFound = true;
        countTileUpload();
        return true;
      }
    }
    const coverResult = await attachViaUploadTile(COVER_TILE_TEXT, attachCoverLetterFile);
    if (coverResult) {
      recordResult(coverResult.attached ? "filled" : "skipped", "Cover letter", coverResult.attached ? "Attached (through the Attach a Cover Letter tile)" : coverResult.reason || "Couldn't attach — attach manually");
      if (coverResult.attached) {
        countTileUpload();
        return true;
      }
    }
    return false;
  }

  // Run at the START of a fill pass: upload any waiting tile, then give the
  // site time to parse/reload before filling. If it doesn't reload, the
  // pass simply carries on after the wait.
  let tileWaitDone = false;
  async function uploadTilesBeforeFilling() {
    const findTile = () =>
      deepQueryAll(document, "div, span, a, button")
        .some((el) => isVisible(el) && (RESUME_TILE_TEXT.test(normalize(el.textContent || "")) || COVER_TILE_TEXT.test(normalize(el.textContent || ""))));
    let hasTile = findTile();
    // Confirmed real (Seagate, after the résumé upload's reload): the fill
    // started before SAP had drawn "My Documents" again, saw no "Attach a
    // Cover Letter" tile, and moved on — the cover letter was never tried.
    // On a page built from SAP's attachment tiles, wait for them first.
    const usesTiles = !!document.querySelector('.attachmentBtn, [id$="_attachIcon"], .addAttachments') || /sapsf|successfactors/i.test(location.hostname);
    // Once per page load — after both files are in, no tile is left to find
    // and later passes mustn't each wait for nothing.
    if (!hasTile && usesTiles && !tileWaitDone) {
      tileWaitDone = true;
      for (let i = 0; !hasTile && i < 16; i++) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        hasTile = findTile();
      }
      console.log("[DsAutoapply] upload tiles: waited for SAP's tiles — waiting tile found?", hasTile);
    }
    if (!hasTile || !(await tryUploadTiles())) return;
    showAiStatus("Uploaded a file — waiting for the site to read it before filling…");
    console.log("[DsAutoapply] upload tile attached — waiting for the site to parse/reload before filling");
    await new Promise((resolve) => setTimeout(resolve, 10000));
    showAiStatus("");
  }

  // ---- Dayforce "Import Resume" ----
  // Confirmed real (Dayforce, watched live): importing the résumé rebuilds
  // the whole form ~4s after the file is picked — it creates the Education/
  // Employment cards itself (1 + 3, matching the profile) and empties the
  // other fields, then shows "Your file was imported.". Filling first meant
  // everything was wiped, then duplicated. Only on Dayforce, only with its
  // own Import Resume button and upload present.
  function isDayforceImportPage() {
    return (
      /(^|\.)dayforcehcm\.com$/.test(location.hostname) &&
      !!document.querySelector('[test-id="import-resume-section-button"]') &&
      !!document.querySelector("#jobPostingApplication_files_resume")
    );
  }
  function dayforceSavedCardCount() {
    return document.querySelectorAll('[test-id="educationHistory-edit-button"], [test-id="workHistory-edit-button"]').length;
  }
  // The section's own saved cards (Edit buttons) — Dayforce already has its
  // entries, so no "Add" and no new entry forms there.
  function dayforceSectionHasSavedCards(sectionKey) {
    if (!isDayforceImportPage()) return false;
    const testId = sectionKey === "education" ? "educationHistory-edit-button" : sectionKey === "experience" ? "workHistory-edit-button" : null;
    return !!testId && !!document.querySelector(`[test-id="${testId}"]`);
  }
  function markDayforceResumeInputsAttempted() {
    for (const input of document.querySelectorAll("#jobPostingApplication_files_resume")) attemptedSignatures.add(fieldSignature(input));
  }
  // Run at the START of a fill pass: import the résumé first, wait for
  // Dayforce to finish, then the normal fill runs on the rebuilt form.
  let dayforceImportDone = false;
  async function importResumeFirstOnDayforce() {
    if (dayforceImportDone || !isDayforceImportPage()) return;
    dayforceImportDone = true;
    // Already imported (an earlier Fill, or by hand) — never import twice.
    if (dayforceSavedCardCount() > 0) {
      markDayforceResumeInputsAttempted();
      resumeFileInputFound = true;
      console.log("[DsAutoapply] Dayforce: résumé already imported (saved entries on the page) — not importing again");
      return;
    }
    const input = document.querySelector("#jobPostingApplication_files_resume");
    showAiStatus("Importing the résumé into Dayforce first…");
    const started = Date.now();
    const result = await attachResumeFile(input);
    if (!result?.attached) {
      showAiStatus("");
      console.log("[DsAutoapply] Dayforce: couldn't attach the résumé for import — normal fill");
      return;
    }
    const imported = () =>
      dayforceSavedCardCount() > 0 ||
      Array.from(document.querySelectorAll(".ant-message, .ant-notification, [role=alert]")).some((el) => /your file was imported/i.test(el.textContent || ""));
    let done = false;
    for (let i = 0; i < 80 && !done; i++) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      done = imported();
    }
    // Let the rebuilt form settle before filling it.
    await new Promise((resolve) => setTimeout(resolve, 1000));
    markDayforceResumeInputsAttempted();
    resumeFileInputFound = true;
    showAiStatus("");
    const secs = ((Date.now() - started) / 1000).toFixed(1);
    console.log(`[DsAutoapply] Dayforce: résumé ${done ? "imported" : "attached, but no import confirmation within 20s"} after ${secs}s — filling the rest`);
    recordResult("filled", "Resume/CV", done ? "Imported into Dayforce first — it filled its own education/job entries" : "Attached — Dayforce didn't confirm the import, please check");
  }

  async function flagUnreachableResumeUploadIfNeeded() {
    if (resumeFileInputFound || resumeUploadFallbackShown) return;
    if (await tryUploadTiles()) return;
    // Uploaded through a tile on an earlier load of this page (the site
    // reloaded after it) — not an unreachable upload.
    if (tileUploadsSoFar() > 0) return;
    const candidates = deepQueryAll(document, "label, h1, h2, h3, h4, h5, h6, legend");
    const hasResumeLabel = candidates.some((el) => {
      const text = normalize(el.textContent || "");
      return text.length > 0 && text.length < 40 && (matchesWholeWord(text, "resume") || matchesWholeWord(text, "cv"));
    });
    if (!hasResumeLabel) return;
    resumeUploadFallbackShown = true;
    // showManualResumePrompt no-ops until resumeFileUrl is actually
    // populated — every other caller reaches it via attachResumeFile
    // (which fetches it first); this path never calls that at all since
    // there's no file input to attach to, so it has to fetch explicitly.
    await getResumeFileUrl();
    recordResult("skipped", "Resume/CV", "Couldn't find an upload field to auto-attach — use the download link below");
    showManualResumePrompt();
  }

  // Looks for a word/character limit stated near the field (common
  // phrasing: "Cover Letter (max 200 words)"), preferring that exact
  // figure over inferring one from a raw maxlength attribute — a stated
  // word count is precise, while maxlength is a character budget that has
  // to be estimated into words. Falls back to maxlength only when nothing
  // nearby states a limit in words. Returns null when no limit is found
  // anywhere, meaning the field is genuinely unconstrained.
  function detectWordLimit(field) {
    const nearbyText = normalize(
      [labelForField(field), field.parentElement?.textContent, field.parentElement?.parentElement?.textContent]
        .filter(Boolean)
        .join(" ")
    );
    const wordMatch = nearbyText.match(/\b(\d{2,5})\s*words?\b/);
    if (wordMatch) return Number(wordMatch[1]);

    const charMatch = nearbyText.match(/\b(\d{2,6})\s*(characters?|chars?)\b/);
    if (charMatch) return Math.floor(Number(charMatch[1]) / 6); // rough chars-per-word estimate

    if (field.maxLength && field.maxLength > 0) return Math.floor(field.maxLength / 6);

    return null;
  }

  // The backend returns a structured object (header/greeting/body
  // paragraphs), not plain text — flattened here into what actually goes
  // in a textarea.
  function buildCoverLetterText(coverLetter) {
    return [coverLetter.greeting, coverLetter.body?.introduction, coverLetter.body?.experience, coverLetter.body?.skills, coverLetter.body?.closing]
      .filter(Boolean)
      .join("\n\n");
  }

  // Backstop against the field's own real constraint regardless of how
  // closely the AI's "aim for N words" instruction was actually followed —
  // an AI length instruction is a strong hint, not a guarantee.
  function truncateToWordLimit(text, wordLimit) {
    if (!wordLimit) return text;
    const words = text.split(/\s+/);
    return words.length <= wordLimit ? text : `${words.slice(0, wordLimit).join(" ")}...`;
  }

  // Shows the resume's pre-generated cover letter for a text-shaped
  // "Cover Letter" field — always review-before-insert, never auto-inserted.
  // There's no on-demand generation call: the optimization flow
  // already generates one cover letter per resume version up front (see
  // ResumeVersion.coverLetter / ResumeVersionCard.tsx's "Cover letter"
  // button), fetched alongside the resume file in getResumeFileUrl() — this
  // just formats and word-limit-trims it.
  async function generateAndSuggestCoverLetter(field, fieldLabel) {
    if (!pendingHandoff?.candidateId) {
      recordResult("skipped", fieldLabel, 'Only available when applying via "Apply with Autofill" from the Recruiter app');
      return;
    }

    const wordLimit = detectWordLimit(field);
    await getResumeFileUrl(); // ensures resumeCoverLetter is populated
    console.log("[DsAutoapply] cover letter available:", Boolean(resumeCoverLetter), "word limit detected:", wordLimit);

    if (!resumeCoverLetter) {
      recordResult("skipped", fieldLabel, "No cover letter available for this resume");
      return;
    }

    const coverLetterText = truncateToWordLimit(buildCoverLetterText(resumeCoverLetter), wordLimit);

    showSuggestionCard(fieldLabel, coverLetterText, true, (finalValue) => {
      typeCharacterByCharacter(field, finalValue);
      recordResult("filled", fieldLabel, "Cover letter (reviewed)");
    });
    recordResult(
      "skipped",
      fieldLabel,
      wordLimit ? `Found a cover letter (trimmed to ${wordLimit} words) — review and click Insert` : "Found a cover letter — review and click Insert"
    );
  }

  // Confirmed real: "Phone" showed up 3 times in the sidebar's list, all
  // reporting the identical value — this session alone involved many
  // repeated "Fill this application"/"AI-fill" clicks on the SAME
  // still-open job (chasing other bugs), and fieldResults never collapsed
  // a later call reporting the exact same field+value as an earlier one, so
  // every re-scan just appended another row (and kept inflating the
  // "N filled" counter). Deduping on label+detail together (not label
  // alone) is deliberate: repeated-entry sections legitimately record
  // several rows sharing a bare label like "Institution" within a SINGLE
  // scan (one per Education entry) — those have DIFFERENT detail values and
  // must stay distinct rows; only an exact repeat (same label, same value)
  // is the redundant case this exists to collapse.
  // recordResult is called from ~30 places throughout this file, unchanged
  // — it's now a thin dispatcher. In the top frame (where the sidebar
  // actually lives, see setHostPosition/injectSidebar) it renders directly,
  // same as always. In any other frame — a form living inside an iframe —
  // there's no local sidebar to render into at all, so the result is
  // relayed to the top frame over postMessage instead, where
  // recordResultLocal runs exactly the same rendering code.
  // Confirmed real, serious (KKR/Greenhouse): postMessage isn't queued —
  // if the top frame's script (and its "message" listener below) hasn't
  // actually run yet at the moment this fires, the message is just gone,
  // not delayed. A cross-origin iframe (the real form) routinely finishes
  // its ENTIRE fill pass and sends a dozen+ of these before the outer
  // page's own content script has even loaded, since Chrome doesn't
  // guarantee injection order across frames — the sidebar showed "0
  // filled" while the iframe's own console proved most of the form had
  // actually been filled correctly. Keeping every sent result here lets
  // this frame replay its whole history on request (see the
  // "remote-request-resend" handler below) once the top frame is
  // confirmed ready, instead of a one-shot send that can silently vanish.
  const localResultHistory = [];

  function recordResult(status, label, detail) {
    if (window.self !== window.top) {
      localResultHistory.push({ status, label, detail });
      window.top.postMessage({ source: "dsautoapply-extension", type: "remote-field-result", status, label, detail }, "*");
      return;
    }
    recordResultLocal(status, label, detail);
  }

  function recordResultLocal(status, label, detail) {
    // showSuggestionCard now auto-inserts immediately instead of waiting
    // for a manual "Insert" click — every call site that renders a
    // suggestion still separately logs this exact placeholder message
    // right after, but by the time that line runs, the real "filled"/
    // "skipped" outcome (from the auto-invoke that already happened) is
    // already recorded. Showing this too would just add a stale,
    // never-actionable "review above and click Insert" line with nothing
    // left to review or click.
    if (/review (above and click Insert|and click Insert)/.test(detail || "")) return;
    // One console line per outcome — many answers (Yes/No buttons, radio
    // groups, checkboxes) otherwise leave no trace at all, so a form that
    // "didn't fill" could not be told apart from one that filled and was
    // then reset by the page.
    console.log("[DsAutoapply] result:", status, "|", label, "|", detail);
    // Cheap check (isConnected) on every result — self-heals the sidebar if
    // an SPA re-render wiped it since injectSidebar()'s own initial call
    // (see that function's comment). No-ops instantly when it's still there.
    injectSidebar();
    const resolvedLabel = label || "Unlabeled field";
    const resolvedDetail = detail || "";
    const existingIndex = fieldResults.findIndex(
      (r) => r.label === resolvedLabel && r.detail === resolvedDetail
    );
    if (existingIndex !== -1) {
      const previous = fieldResults[existingIndex];
      if (previous.status === "filled") filledCount -= 1;
      else skippedCount -= 1;
      fieldResults[existingIndex] = { status, label: resolvedLabel, detail: resolvedDetail };
    } else {
      // Confirmed real: a pending "review above and click Insert" entry
      // (showSuggestionCard's companion recordResult call, logged the
      // moment a suggestion is offered) and the REAL outcome once Insert
      // is actually clicked always have different detail text by design —
      // the exact match above never recognizes them as the same field, so
      // both stayed in the results list forever ("Gender*" shown twice:
      // once still asking for review, once already ticked done). Only
      // safe to collapse the two when there's EXACTLY ONE pending entry
      // under this label — a repeated-entry field (e.g. "Field of Study",
      // once per education) can have several simultaneous pending entries
      // sharing the same generic label, and guessing which one a later
      // result belongs to would risk silently erasing the wrong one.
      // A later SUCCESS also supersedes an earlier failed attempt on the
      // same field (confirmed real, Mattel: a dropdown that visibly filled
      // on a later attempt still listed "Couldn't find a matching option").
      // Same exactly-one-entry safety rule as above.
      const pendingIndexes = [];
      fieldResults.forEach((r, i) => {
        if (
          r.label === resolvedLabel &&
          r.status === "skipped" &&
          (/review above and click Insert/.test(r.detail) || status === "filled")
        ) {
          pendingIndexes.push(i);
        }
      });
      if (pendingIndexes.length === 1) {
        skippedCount -= 1;
        fieldResults[pendingIndexes[0]] = { status, label: resolvedLabel, detail: resolvedDetail };
      } else {
        fieldResults.push({ status, label: resolvedLabel, detail: resolvedDetail });
      }
    }
    if (status === "filled") filledCount += 1;
    else skippedCount += 1;
    updateSidebarCounter();
    renderFieldResults();
  }

  // Skills fields come in two common shapes and there's no reliable way to
  // tell which one from the DOM alone, so this detects it at runtime: type
  // the first skill + Enter, then check whether the field cleared itself.
  // A tag/chip input consumes the entry and empties for the next one; a
  // plain text/textarea field just keeps what was typed. Autocomplete-only
  // skill pickers (type, click a suggestion, no free typing accepted) are
  // out of scope — if neither shape is detected, this reports failure and
  // the caller flags it as "need attention" rather than claiming success.
  async function getJobDescriptionText() {
    if (jobDescriptionFetched) return jobDescriptionText;
    // Picked job belongs to a different company than this page (see
    // reconcileJobWithPage) — its description describes the wrong role.
    if (pendingHandoff?.jobMismatch) return null;
    jobDescriptionFetched = true;
    if (!pendingHandoff?.jobId) return null;
    const jobResult = await sendMessage({ type: "API_FETCH", path: `/api/v1/jobs/${pendingHandoff.jobId}` });
    if (jobResult?.ok) {
      jobDescriptionText = [jobResult.data?.title, jobResult.data?.description, ...(jobResult.data?.skills || [])]
        .filter(Boolean)
        .join("\n");
    }
    return jobDescriptionText;
  }

  function skillAppearsIn(skill, haystack) {
    const escaped = skill.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (!escaped) return false;
    return new RegExp(`(?<![A-Za-z0-9])${escaped}(?![A-Za-z0-9])`, "i").test(haystack);
  }

  // Skills the job description actually mentions, in the resume's own order,
  // capped at MAX_SKILLS_TO_FILL. If fewer than MIN_JD_MATCHED_SKILLS match
  // (wording differences like "Node" vs "Node.js", or no description on
  // file), the matches still come first but the rest of the resume's skills
  // pad the list, so the field is never left nearly empty.
  async function skillsForJob(allSkills) {
    if (filteredSkillsCache && filteredSkillsSource === allSkills) return filteredSkillsCache;
    const jd = await getJobDescriptionText();
    let chosen;
    if (!jd) {
      chosen = allSkills.slice(0, MAX_SKILLS_TO_FILL);
    } else {
      const matched = allSkills.filter((s) => skillAppearsIn(s, jd));
      const rest = allSkills.filter((s) => !matched.includes(s));
      chosen = (matched.length >= MIN_JD_MATCHED_SKILLS ? matched : [...matched, ...rest]).slice(0, MAX_SKILLS_TO_FILL);
      console.log("[DsAutoapply] skills:", matched.length, "of", allSkills.length, "appear in the job description; filling", chosen.length);
    }
    filteredSkillsCache = chosen;
    filteredSkillsSource = allSkills;
    return chosen;
  }

  // Synchronous view for suggestion previews — the real filtered list once
  // fillSkillsField has computed it, otherwise the same cap on the raw list.
  function skillsPreview() {
    return filteredSkillsSource === resumeSkills && filteredSkillsCache
      ? filteredSkillsCache
      : resumeSkills.slice(0, MAX_SKILLS_TO_FILL);
  }

  async function fillSkillsField(field) {
    if (!resumeSkills || resumeSkills.length === 0) {
      resumeSkills = await refetchResumeSkills();
    }
    if (!resumeSkills || resumeSkills.length === 0) {
      console.log("[DsAutoapply] skills: nothing to fill — resumeSkills is empty (no resume handoff/data for this session)");
      return false;
    }
    const skills = await skillsForJob(resumeSkills);

    // Workday's "Type to Add Skills" is the same multiselect-search widget
    // as School/Field of Study — typing opens a checkbox-option dropdown
    // that must actually be clicked, Enter doesn't commit anything there.
    if (isMultiselectSearchBox(field)) {
      return fillMultiselectSearch(field, skills, labelForField(field) || "skills");
    }

    field.focus();
    field.dispatchEvent(new Event("focus", { bubbles: true, composed: true }));

    typeStringInto(field, skills[0]);
    dispatchEnterKey(field);
    field.dispatchEvent(new Event("change", { bubbles: true, composed: true }));

    await new Promise((resolve) => setTimeout(resolve, 150));

    const isTagInput = !field.value || field.value.trim() === "";

    if (isTagInput) {
      for (let i = 1; i < skills.length; i++) {
        typeStringInto(field, skills[i], { clearFirst: false });
        dispatchEnterKey(field);
        field.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    } else {
      // Plain text field — overwrite the first-skill-only value with the
      // full joined list instead of leaving just one skill typed in.
      const descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value");
      descriptor.set.call(field, "");
      field.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
      typeStringInto(field, fitTextToLimit(skills.join(", "), characterLimitFor(field)), { clearFirst: false });
      field.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
      await enforceCharacterLimit(field);
    }

    field.blur();
    field.dispatchEvent(new Event("blur", { bubbles: true, composed: true }));
    field.dispatchEvent(new Event("focusout", { bubbles: true, composed: true }));
    return true;
  }

  // Queues a field the deterministic matchers didn't recognize for the AI
  // classification fallback — only if it has a resolvable label long enough
  // to plausibly be a real question (same >=10-char heuristic already used
  // by collectUnansweredQuestions, to avoid scooping up stray cosmetic
  // fields with no label).
  // Address parts are filled only from the saved address (fillAddressLookup-
  // Combobox / valueForKey) — never AI-answered. Confirmed real (an Oracle
  // Recruiting form): the AI pass replaced a correctly picked ZIP with a
  // different one and typed into Street/City/County lookups.
  function isAddressPartLabel(label) {
    const n = normalize(label || "");
    return /\b(street|address|zip|postal|postcode|city|county|state|province|apartment|unit number|suite)\b/.test(n) && n.split(" ").length <= 10;
  }

  // answerOnly: skip the AI classify step (it could map the question back
  // onto a plain profile field) and go straight to the answer pass.
  async function maybeQueueFieldForClassification(field, signature, { answerOnly = false } = {}) {
    if (queuedFieldSignatures.has(signature)) return;
    if (isAddressPartLabel(labelForField(field) || field.getAttribute("aria-label") || field.getAttribute("placeholder") || "")) {
      queuedFieldSignatures.add(signature);
      return;
    }
    const label = (
      labelForField(field) ||
      field.getAttribute("aria-label") ||
      field.getAttribute("placeholder") ||
      ""
    ).trim();
    if (label.length < 10 || label.length > MAX_QUESTION_LABEL_LENGTH) return;
    // EEO dropdowns (Hispanic/Latino, race, veteran, ...) are answered from
    // the candidate's EEO profile by the combobox scan — confirmed real
    // (Canonical's Greenhouse): "Are you Hispanic/Latino?" was queued here
    // first, the scan then skipped it as already queued, and the AI picked
    // "Decline To Self Identify" instead of the saved answer (No).
    if (isComboboxField(field) && isSensitiveSelfIdQuestion(normalize(label))) return;
    // Someone else's details (referrer, emergency contact...) — never sent to
    // the AI passes, which answered "Referrer's First Name" with the
    // candidate's own name (confirmed real: NYU Langone).
    if (isAboutAnotherPerson(normalize(label))) {
      queuedFieldSignatures.add(signature);
      recordResult("skipped", label, "Asks for someone else's details (referrer/contact) — left for you");
      return;
    }
    // Confirmed real (CATS One): a masked "Date Available" field got queued
    // here like any other unrecognized field and came back from the AI
    // pass with "Immediately" — a reasonable phrase, not a valid value for
    // a field that expects an actual calendar date. Free text can never be
    // a valid answer for a date-shaped field, so that path is closed off
    // entirely — but for the specific "when can you start" question, an
    // always-VALID default exists: today's own date, correctly formatted
    // for whatever this field expects (formatDateForField already handles
    // native type="date" vs. various masked placeholder formats). Still
    // review-before-insert, same as everything else — never auto-filled.
    // Confirmed real (Bose's Workday "When are you available to start?"):
    // the date is three Month/Day/Year spinbuttons, not one date-shaped box,
    // so the today's-date suggestion below never fired — all three went to
    // the AI, which answered "Immediately" (not a date). Same suggestion,
    // one card for the whole date, each segment typed its own part.
    const startSegments = segmentedDateInputs(field);
    if (startSegments && isStartDateQuestion(normalize(label)) && !isInsideEducationOrExperienceSection(field)) {
      const segmentInputs = [startSegments.month, startSegments.day, startSegments.year].filter(Boolean);
      const alreadyOffered = segmentInputs.some((input) => queuedFieldSignatures.has(fieldSignature(input)));
      for (const input of segmentInputs) queuedFieldSignatures.add(fieldSignature(input));
      if (alreadyOffered) return;
      const now = new Date();
      const mm = String(now.getMonth() + 1).padStart(2, "0");
      const dd = String(now.getDate()).padStart(2, "0");
      const yyyy = String(now.getFullYear());
      const shown = startSegments.day ? `${mm}/${dd}/${yyyy}` : `${mm}/${yyyy}`;
      renderStoredValueSuggestion(label, `${shown} (today)`, async () => {
        const ok = await typeSegmentedDate([
          [startSegments.month, mm],
          [startSegments.day, dd],
          [startSegments.year, yyyy],
        ]);
        recordResult(ok ? "filled" : "skipped", label, ok ? `${shown} (today's date, reviewed)` : "Couldn't enter the date correctly — please set it manually");
      });
      recordResult("skipped", label, "Suggested today's date — review above and click Insert, or set an exact date directly");
      return;
    }

    if (isDateShapedField(field)) {
      const questionText = normalize(label);
      // "Start Date" is exactly as common a label on a degree/job entry
      // (when did you begin) as it is on a "when can you start work"
      // screening question — confirmed real: an Education entry's own
      // Start Date field (which EDUCATION_FIELD_MATCHERS has no key for,
      // since we only track graduationYear) got wrongly offered "today" as
      // if it were a job-availability date. Only apply the job-start
      // assumption outside a structural Education/Experience section.
      if (isStartDateQuestion(questionText) && !isInsideEducationOrExperienceSection(field)) {
        queuedFieldSignatures.add(signature);
        const todayFormatted = formatDateForField(field, new Date().toISOString());
        if (todayFormatted) {
          renderStoredValueSuggestion(label, `${todayFormatted} (today)`, async () => {
            if (await fillDateField(field, todayFormatted)) {
              recordResult("filled", label, `${todayFormatted} (today's date, reviewed)`);
            } else {
              recordResult("skipped", label, "Couldn't enter the date correctly — please set it manually");
            }
          });
          recordResult("skipped", label, "Suggested today's date — review above and click Insert, or set an exact date directly");
        }
      }
      return;
    }

    // Gender/sensitive-demographic checks belong here too — confirmed
    // real: "Gender (International)" showed up on one Oracle Cloud page
    // as a radio group, on another as a plain <input type="text">, and
    // native <select> gender fields are already caught upstream by
    // fillScreeningSelect before this function is ever reached for them.
    // Every widget shape needs the same "use stored profile data, never
    // AI-guess" treatment, not just the ones already wired.
    const questionText = normalize(label);
    if (isGenderIdentityQuestion(questionText)) {
      queuedFieldSignatures.add(signature);
      const stored = profile?.gender;
      if (stored) {
        renderStoredValueSuggestion(label, stored, () => {
          if (field.tagName === "TEXTAREA") {
            typeCharacterByCharacter(field, stored);
          } else {
            setNativeValue(field, stored);
          }
          recordResult("filled", label, `${stored} (from your profile, reviewed)`);
        });
        recordResult("skipped", label, "Suggested from your profile — review above and click Insert");
      } else {
        recordResult("skipped", label, "Gender identity question — no gender set in your profile, please answer directly");
      }
      return;
    }
    if (isDisabilityQuestion(questionText)) {
      queuedFieldSignatures.add(signature);
      const stored = eeoDisabilityText();
      if (stored) {
        renderStoredValueSuggestion(label, stored, () => {
          if (field.tagName === "TEXTAREA") {
            typeCharacterByCharacter(field, stored);
          } else {
            setNativeValue(field, stored);
          }
          recordResult("filled", label, `${stored} (from the candidate's EEO profile, reviewed)`);
        });
        recordResult("skipped", label, "Suggested from the candidate's EEO profile — review above and click Insert");
      } else {
        recordResult("skipped", label, "Voluntary demographic question — no disability status set in the candidate's EEO profile, please answer directly");
      }
      return;
    }
    if (isSensitiveSelfIdQuestion(questionText)) {
      queuedFieldSignatures.add(signature);
      const stored = sensitiveSelfIdFreeText(questionText);
      if (stored) {
        const insertValue = () => {
          if (field.tagName === "TEXTAREA") {
            typeCharacterByCharacter(field, stored);
          } else {
            setNativeValue(field, stored);
          }
          recordResult("filled", label, `${stored} (from the candidate's EEO profile, reviewed)`);
        };
        if (isRaceOrEthnicityQuestion(questionText)) {
          insertValue();
        } else {
          renderStoredValueSuggestion(label, stored, insertValue);
          recordResult("skipped", label, "Suggested from the candidate's EEO profile — review above and click Insert");
        }
      } else {
        recordResult("skipped", label, "Voluntary demographic question — left for you to answer directly");
      }
      return;
    }

    queuedFieldSignatures.add(signature);
    // Confirmed real, serious (Mattel/SmartRecruiters' "What best describes
    // your SQL proficiency and BigQuery experience?"): a plain <input> can
    // still be a combobox-shaped field with a live dropdown of real,
    // pre-written answer choices (the same isComboboxField shape
    // fillField's own recognized-field path already knows to route through
    // fillCustomCombobox instead of a raw value) — but this "unrecognized"
    // path only ever gathered options for an actual <select>, leaving
    // options undefined for everything else regardless of whether a real
    // option list existed. The AI then had no way to know those 4 exact
    // phrased choices were on screen, and composed its own free-text
    // sentence instead of picking one of them — which this exact widget's
    // own validation is very likely to reject outright (same class of bug
    // already fixed for Wellfound's "Set Your Location" above). Opening it
    // once here (gatherComboboxOptions already closes it again afterward)
    // costs nothing when it isn't combobox-shaped at all — this only runs
    // for fields isComboboxField recognizes.
    const options = field.tagName === "SELECT"
      ? Array.from(field.options)
          .map((o) => o.textContent.trim())
          .filter((t) => t && !PLACEHOLDER_OPTION_TEXT.test(normalize(t)))
      : isComboboxField(field)
        ? await gatherComboboxOptions(field)
        : undefined;
    pendingClassificationItems.push({
      kind: field.tagName !== "SELECT" && isComboboxField(field) ? "combobox" : "field",
      field,
      button: field.tagName !== "SELECT" && isComboboxField(field) ? field : undefined,
      questionText: label,
      fieldType: field.tagName === "SELECT" ? "select" : field.type || "text",
      options,
      answerOnly,
    });
  }

  async function fillField(field) {
    await fillCheckpoint();
    const signature = fieldSignature(field);
    // Experience From/To date pickers belong to scanAndFillExperienceDatePickers
    // (matched to the right profile job, month-year format) — never the
    // generic path, which could queue them for a free-text AI answer.
    if (
      field.tagName === "INPUT" &&
      EXPERIENCE_DATE_LABEL.test((field.getAttribute("aria-label") || "").trim()) &&
      experienceEntryFor(field)
    ) {
      return;
    }
    // placeholder sits before the final "Unlabeled field" fallback, not
    // before name/id/aria-label — those are still stronger signals when
    // present, but a field with none of them (confirmed real on Breezy:
    // Company/Title carry only a placeholder, no name/id/label at all)
    // shouldn't show as generic "Unlabeled field" in the sidebar when the
    // placeholder text is right there and already used to classify it.
    const fieldLabel = labelForField(field) || field.getAttribute("aria-label") || field.name || field.id || field.getAttribute("placeholder") || "Unlabeled field";
    // Already attempted this logical field once (regardless of whether the
    // current DOM node is the same object) — never touch it again. This is
    // what lets a manual clear stick instead of silently being refilled.
    // One exception: the page threw the element away and rendered a fresh,
    // EMPTY one with the same signature — confirmed real, recurring (Analog
    // Devices' / Carrier's Workday): the address section was filled in the
    // draft's country layout, then rebuilt for the corrected country, and
    // the new Address Line 1/City/Postal Code (same ids) were skipped as
    // "already attempted" though the sidebar said filled. A manual clear
    // keeps the SAME element, so it still sticks.
    if (attemptedSignatures.has(signature)) {
      const previous = attemptedFieldElements.get(signature);
      const rerenderedEmpty = previous && previous !== field && !previous.isConnected && !field.value;
      if (!rerenderedEmpty) return;
      // Never for a file input: one always reads empty after the page
      // rebuilds it, even with the file kept (shown as "prathik-reddy...").
      // Confirmed real (Dayforce's "Import Resume"): each re-attach was
      // re-imported, the page rebuilt the form, and the "empty" new input
      // was attached again — an endless loop.
      if (field.type === "file") {
        console.log("[DsAutoapply] file input re-rendered by the page after it was attached — not attaching again:", fieldLabel);
        return;
      }
      attemptedSignatures.delete(signature);
      console.log("[DsAutoapply] field was re-rendered empty by the page — filling again:", fieldLabel);
    }
    attemptedFieldElements.set(signature, field);

    // Confirmed real (Precision Solutions' iCIMS "Availability to Start Date
    // (Month / Day / Year)"): Month and Day are <select>s labelled just
    // "Month"/"Day" and Year a text box (ids rcf2120_Month/_Date/_Year), so
    // the start-date suggestion — keyed off the QUESTION text — never saw
    // the question and nothing was offered. Recognized by the shared id
    // prefix; only a start-date question takes this path, any other split
    // date continues below exactly as before.
    const splitDate = splitDateParts(field);
    if (splitDate && !isInsideEducationOrExperienceSection(field)) {
      const question = splitDateQuestionText(splitDate);
      if (question && isStartDateQuestion(normalize(question))) {
        for (const part of [splitDate.month, splitDate.day, splitDate.year]) {
          if (!part) continue;
          attemptedSignatures.add(fieldSignature(part));
          queuedFieldSignatures.add(fieldSignature(part));
        }
        if (offeredSplitDates.has(splitDate.prefix)) return;
        offeredSplitDates.add(splitDate.prefix);
        const now = new Date();
        const shown = `${String(now.getMonth() + 1).padStart(2, "0")}/${String(now.getDate()).padStart(2, "0")}/${now.getFullYear()}`;
        const label = question.split("\n")[0].trim().slice(0, 120);
        renderStoredValueSuggestion(label, `${shown} (today)`, async () => {
          const ok = await fillSplitDate(splitDate, now);
          recordResult(ok ? "filled" : "skipped", label, ok ? `${shown} (today's date, reviewed)` : "Couldn't enter the date correctly — please set it manually");
        });
        recordResult("skipped", label, "Suggested today's date — review above and click Insert, or set an exact date directly");
        return;
      }
    }

    // Confirmed real (BambooHR's Fabric UI widget — Gender/Ethnicity/
    // Disability/State/Country selects all use this shape): the actual
    // interactive control is a <button aria-haspopup="true"> that opens a
    // portal-rendered options menu; the paired <select aria-hidden="true">
    // sitting next to it is a pure decoy the page's own JS keeps in sync
    // for submission — it always starts with zero real <option>s (just one
    // empty placeholder), so treating it as a real native select read its
    // option list as empty and reported "no matching option found" even
    // though a real, fillable value existed. scanAndFillGenericComboboxes
    // handles the actual <button> instead; nothing is ever recoverable by
    // touching the decoy <select> directly.
    if (field.tagName === "SELECT" && field.getAttribute("aria-hidden") === "true") return;

    if (field.type === "file") {
      // Confirmed real, serious bug (Workday, 7-Eleven's job form): this
      // treated EVERY <input type="file"> on the page as "the resume
      // slot," with nothing distinguishing the actual top-level Resume/CV
      // field from a per-entry generic "Attachments" dropzone nested
      // inside e.g. a Certifications entry (Workday reuses the identical
      // file-upload widget markup for both). The certification's own
      // Attachments field sits earlier in the DOM and got the resume file
      // instead, leaving the real Resume/CV field empty. Skipping any
      // file input inside a repeated-entry section here — those are
      // per-entry supplementary attachments, never the primary resume.
      if (isInsideRepeatedEntrySection(field)) return;
      resumeFileInputFound = true;
      if (field.value) return;
      // Confirmed real (Johns Hopkins APL's iCIMS form): this widget
      // submits the WHOLE PAGE (a real navigation, not AJAX) the instant a
      // resume file is chosen, so the server can parse it and re-render the
      // form. Per browser security, a real <input type="file">'s .value is
      // ALWAYS blank on any fresh page load — reload included — so the
      // check above can never see "already attached" once the page has
      // reloaded even once. iCIMS's own markup carries the true state in a
      // sibling hidden input named "<fieldId>_FileName" (its own visible
      // "current file" display reads from the same value), which — being a
      // plain hidden field, not a file input — DOES survive a reload.
      // Without this, our own automatic fill-on-page-load kept re-selecting
      // the same file on every reload, re-triggering iCIMS's own
      // submit-and-reload cycle indefinitely — visible as the resume field
      // re-uploading itself over and over.
      // iCIMS's naming convention REPLACES the file input's own "_File"
      // suffix with "_FileName" for the companion hidden field (confirmed
      // real: "PortalProfileFields.Resume_File" -> companion
      // "PortalProfileFields.Resume_FileName", not
      // "PortalProfileFields.Resume_File_FileName") — appending onto the
      // full id instead of replacing the suffix built a nonexistent id, so
      // this lookup always returned null and the guard below never
      // actually fired, letting the same re-upload/re-submit loop this was
      // meant to stop keep happening exactly as before.
      const companionFileName = document.getElementById(`${field.id.replace(/_File$/, "")}_FileName`);
      if (companionFileName && companionFileName.value) return;
      attemptedSignatures.add(signature);
      // A "cover letter" upload is a genuinely different document from the
      // resume — attaching the resume into it would be actively wrong, not
      // just unhelpful. It gets the version's own generated cover letter
      // instead (see attachCoverLetterFile), or a manual-attach note.
      // An unlabeled upload (ClearCompany's name="files[]") is classified by
      // its block title instead — "Cover Letter", "Certifications", etc.
      const blockTitle = fileInputBlockTitle(field);
      const titleSays = (patterns) => patterns.some((p) => matchesWholeWord(blockTitle, p));
      // "Import your profile" résumé parsers (Ford's Oracle Recruiting): an
      // upload there makes the site parse the résumé and RE-FILL the form —
      // wiping names, rewriting the address, inventing experience entries
      // (a wrong company on one). The user's choice: skip it; the extension
      // fills the form from the profile itself. The real Résumé field is a
      // separate upload and still gets the file.
      if (isResumeImportUpload(field, blockTitle)) {
        attemptedSignatures.add(signature);
        console.log("[DsAutoapply] skipped the site's résumé-import upload (it would overwrite the form):", blockTitle || fieldLabel);
        recordResult("skipped", "Import profile", "Skipped on purpose — the site would overwrite the filled form from the résumé");
        return;
      }
      const labelKind = classify(field);
      let documentKind = null;
      if (labelKind === "coverLetter" || labelKind === "otherDocument") documentKind = labelKind;
      else if (titleSays(["cover letter", "covering letter", "motivation letter"])) documentKind = "coverLetter";
      else if (
        titleSays(["transcript", "transcripts", "writing sample", "additional document", "additional documents", "references", "certification", "certifications", "license", "licenses"])
      ) {
        documentKind = "otherDocument";
      }
      if (documentKind === "coverLetter") {
        await getResumeFileUrl(); // ensures resumeFileName is populated
        const { attached, reason } = await attachCoverLetterFile(field);
        recordResult(attached ? "filled" : "skipped", fieldLabel, attached ? "Attached the generated cover letter (PDF)" : reason);
        return;
      }
      // Confirmed real (Johns Hopkins APL's iCIMS form): "transcripts" and
      // "additional document" upload fields sat on the same page as the
      // real resume field, outside any repeated-entry section, so nothing
      // above stopped them from also being treated as "the resume slot" —
      // the same resume file got attached into all of them.
      if (documentKind === "otherDocument") {
        recordResult("skipped", fieldLabel, "Not the resume field — attach manually if required");
        return;
      }
      // Confirmed real (UKG/UltiPro): "Upload Resume" and the Documents
      // section's general "Upload a file" were both taken as the résumé
      // slot, so the same résumé was listed twice. Once per page: a second
      // upload box is left alone while the first résumé box is still here
      // (a later page of a multi-step form still gets it).
      // By signature, not element: UKG replaces the first box after the
      // upload, and the replacement still means "the résumé box is here".
      const liveFileSignatures = new Set(deepQueryAll(document, 'input[type="file"]').map((input) => fieldSignature(input)));
      if (resumeAttachedSignatures.some((sig) => sig !== signature && liveFileSignatures.has(sig))) {
        console.log("[DsAutoapply] résumé already attached on this page — not attaching it to a second upload:", fieldLabel);
        recordResult("skipped", fieldLabel, "Résumé already attached above — not added a second time");
        return;
      }
      const { attached, fileMissing } = await attachResumeFile(field);
      if (attached && !resumeAttachedSignatures.includes(signature)) resumeAttachedSignatures.push(signature);
      recordResult(
        attached ? "filled" : "skipped",
        "Resume/CV",
        attached
          ? resumeIsFallbackPrimary
            ? "Attached your primary resume (no customized version for this job)"
            : "Attached automatically"
          : fileMissing
            ? "Resume file is missing from storage — re-optimize this candidate's resume, then reload and try again"
            : "Couldn't auto-attach — use the download link below"
      );
      // The manual download link points at this SAME broken URL — showing
      // it when the file is confirmed missing would just hand the
      // candidate a second dead link instead of the real fix.
      if (!attached && !fileMissing) showManualResumePrompt();
      return;
    }

    // Skip a field that already has content the first time we see it —
    // either pre-filled by the page itself or the user got there first.
    // Checkboxes/radios are excluded from this check: their `.value` is the
    // OPTION's value (e.g. "Night Job"), which is non-empty regardless of
    // whether the box is actually checked — confirmed real: a whole
    // standalone checkbox question ("shift preference") was silently
    // skipped here on every pass, never even reaching classification,
    // because every option's `.value` was truthy. Checkbox GROUPS are
    // handled by scanAndFillCheckboxGroups instead; native radios by
    // scanAndFillRadioGroups — this generic loop has nothing useful to do
    // with either type, so just leave them alone rather than bailing out
    // for the wrong reason.
    if (field.type === "checkbox" || field.type === "radio") return;

    // Confirmed real (a BrassRing "Create Profile" candidate portal): a
    // real <input type="password"> is an unambiguous signal on its own —
    // unlike almost everything else in this file, this doesn't need label
    // text matching at all, and deliberately isn't routed through
    // classify()/FIELD_MATCHERS, since an unrecognized password field
    // falling through to the generic AI-classification queue would mean
    // asking an AI to guess a login password, which is never appropriate.
    // Same value fills BOTH "Password" and "Password Verification"/
    // "Confirm Password" — both are type="password" inputs expecting the
    // identical value, no separate matching needed for the second one.
    if (field.type === "password") {
      if (field.value) return;
      const password = profile?.accountPassword;
      if (!password) {
        console.log("[DsAutoapply] password field found but no account password set for this candidate:", fieldLabel);
        return;
      }
      attemptedSignatures.add(signature);
      const filled = setNativeValue(field, password);
      recordResult(
        filled ? "filled" : "skipped",
        fieldLabel,
        filled ? "Filled with the stored account password" : "Couldn't confirm the account password was actually accepted",
      );
      return;
    }

    // Confirmed real (Recruitee): a phone widget that auto-inserts the
    // selected country's dial code the moment it renders — this field's
    // value was already "+1" before the candidate had typed anything at
    // all. That's not a real phone number, just a prefix waiting for one;
    // treating it as "already filled" meant the field was silently skipped
    // forever. Only applies to a BARE prefix (just "+" and 1-4 digits,
    // nothing else) — a field that already has real digits after the
    // country code is a genuinely filled value and still left alone.
    const isBareDialCodePrefix = field.type === "tel" && /^\+\d{1,4}$/.test(field.value.trim());
    // A <select> with no explicit value="" on its placeholder option (e.g.
    // <option>-- No answer --</option>) defaults that option's .value to its
    // own text — so field.value reads as truthy ("-- No answer --") even
    // though nothing has actually been chosen. Confirmed real: "Do you have
    // 8+ years of experience with Power BI?" and "Are you based in LATAM?"
    // both got silently skipped here, never reaching classification or AI,
    // because their unanswered state looked like a real value.
    const isUnansweredSelect =
      field.tagName === "SELECT" &&
      PLACEHOLDER_OPTION_TEXT.test(normalize(field.selectedOptions?.[0]?.textContent || ""));
    if (field.value && !isBareDialCodePrefix && !isUnansweredSelect) {
      console.log("[DsAutoapply] generic field skipped (already has a value):", fieldLabel);
      return;
    }

    const key = classify(field);
    // Confirmed real (Workable): city/postcode/country are aria-hidden,
    // tabindex=-1 mirrors the page fills from its own Address box — and
    // rebuilds that box's text from them, so every fill (and every refill
    // after the page emptied them) appended ", Dallas, 75201, United States"
    // to the visible Address. A hidden address mirror is never filled.
    if (
      key &&
      ["addressStreet", "fullAddress", "addressCity", "addressState", "addressPostalCode", "addressCountry"].includes(key) &&
      field.getAttribute("aria-hidden") === "true" &&
      field.tabIndex === -1
    ) {
      attemptedSignatures.add(signature);
      console.log("[DsAutoapply] hidden address mirror left to the page:", key, "->", fieldLabel);
      return;
    }
    // The user's rule: a real question (a long label) is read and answered
    // in full by the AI from the profile and résumé — never filled from one
    // keyword in it. Confirmed real (UKG/RFA): "...tools ... related to this
    // position ..." got the job title, "...in another state ... relocate"
    // got "Texas", "best way to contact you ... Email, phone, text" got
    // only the email. Text boxes only; short labels still fill directly.
    if (
      key &&
      LONG_QUESTION_PROFILE_KEYS.includes(key) &&
      (field.tagName === "TEXTAREA" || (field.tagName === "INPUT" && !isComboboxField(field))) &&
      fieldLabel.length > 60
    ) {
      console.log("[DsAutoapply] long question — sending it to the AI to answer in full (keyword rule", key, "skipped):", fieldLabel);
      await maybeQueueFieldForClassification(field, signature, { answerOnly: true });
      return;
    }
    if (key && field.tagName === "SELECT") {
      console.log("[DsAutoapply] native <select> classified as", key, "before ever reaching fillScreeningSelect:", fieldLabel);
    }
    if (!key) {
      // A screening question (work auth, relocation, age, etc.) sometimes
      // renders as a plain native <select> rather than radios or a custom
      // combobox — check that before giving up and queueing this for
      // generic AI classification, which has no concept of a Yes/No
      // screening answer.
      if (field.tagName === "SELECT" && (await fillScreeningSelect(field, signature, fieldLabel))) {
        return;
      }
      // A plain text box asking "How did you hear about us?" — no option
      // list to choose from, so LinkedIn is the fixed answer.
      if (field.tagName !== "SELECT" && isReferralSourceQuestion(normalize(fieldLabel))) {
        // Confirmed real (Seagate's SAP SuccessFactors): the box is a
        // dropdown's own <input role="combobox"> — typing "LinkedIn" into it
        // selected nothing, and marking it attempted here kept the dropdown
        // scan (which picks LinkedIn from the real options) from ever trying.
        if (!isMultiselectSearchBox(field) && isComboboxField(field)) {
          // Type-to-search box (aria-autocomplete="list") — confirmed real
          // (Normal Computing's Ashby form, tested live): typing "LinkedIn"
          // narrows the list to exactly "LinkedIn". Type each term in rule
          // order and click the matching option; on a miss the dropdown
          // scan still gets its turn.
          if (field.tagName === "INPUT" && /list|both/.test(field.getAttribute("aria-autocomplete") || "")) {
            const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
            for (const term of ["LinkedIn", "Careers", "Career", "Company Website", "Website"]) {
              field.focus();
              setter.call(field, term);
              field.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
              await new Promise((resolve) => setTimeout(resolve, 900));
              const options = deepQueryAll(null, '[role="option"]').filter(isRealOptionCandidate).map((o) => ({ o, t: optionText(o) }));
              const choice = pickReferralSourceOption(options.map((x) => x.t));
              const hit = choice && options.find((x) => x.t === choice);
              if (hit) {
                clickMatchedOption(hit.o);
                await new Promise((resolve) => setTimeout(resolve, 300));
                attemptedSignatures.add(signature);
                console.log("[DsAutoapply] referral source (type-to-search):", term, "->", choice, ":", fieldLabel);
                recordResult("filled", fieldLabel, choice);
                return;
              }
            }
            setter.call(field, "");
            field.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
            field.blur();
          }
          console.log("[DsAutoapply] referral source is a dropdown — leaving it to the dropdown scan:", fieldLabel);
          return;
        }
        attemptedSignatures.add(signature);
        // Confirmed real (Carrier's Workday): "How Did You Hear About Us?" is
        // a prompt search box, not free text — typing "LinkedIn" only ran a
        // search and nothing was ever selected. Search, then pick the result.
        if (isMultiselectSearchBox(field)) {
          // Same order as pickReferralSourceOption: LinkedIn, then careers —
          // one search at a time, stopping at the first that selects
          // something (this is a multi-select; never pick both).
          let pickedTerm = null;
          for (const term of ["LinkedIn", "Careers", "Career"]) {
            if (await fillMultiselectSearch(field, [term], fieldLabel)) {
              pickedTerm = term;
              break;
            }
          }
          recordResult(pickedTerm ? "filled" : "skipped", fieldLabel, pickedTerm ? `${pickedTerm} (from the list)` : "No LinkedIn or careers option found — please choose directly");
          return;
        }
        // Confirmed real (UMG's Workday, stack trace): typing "LinkedIn" into
        // this question's list picker (a selectinput, not a text box) crashed
        // Workday's form ("Something went wrong"), and every field after it
        // failed. Never typed into; left for the user to pick from the list.
        // On Workday the question is a "Select One" dropdown button; the text
        // input found here is a hidden companion, so any Workday page goes to
        // the dropdown scan (LinkedIn first, then careers) instead.
        if (field.getAttribute("data-uxi-widget-type") === "selectinput" || isWorkdayPage()) {
          console.log("[DsAutoapply] referral source on Workday — not typing into it (it crashes the form); leaving it to the dropdown scan:", fieldLabel);
          return;
        }
        const filled = setNativeValue(field, "LinkedIn");
        recordResult(filled ? "filled" : "skipped", fieldLabel, filled ? "LinkedIn" : `Couldn't confirm "LinkedIn" was actually accepted — please check and fill directly`);
        return;
      }
      // Confirmed real (KKR/Greenhouse): "Company name"/"Title" are plain
      // text inputs for the first Employment entry, same shape/scope as
      // fillRepeatedEntries' own "first entry only" convention — but the
      // structured Experience-section scanner found the WRONG container on
      // this page (matched via an unrelated non-compete question's heading
      // instead of the real Employment section), so it never reached them.
      // classify()'s own generic FIELD_MATCHERS has no company/title keys
      // at all (those live only in EXPERIENCE_FIELD_MATCHERS, used only by
      // the structured scanner), so with that scanner missing them too,
      // real, already-known experience data went completely unused. Scoped
      // to just company/title — not location/startDate/endDate/description,
      // which either need combobox-specific handling (dates) or already
      // have their own dedicated, safer path (location's bare-word risk is
      // handled in classify() itself, not needed again here).
      // Confirmed real (Seagate's SAP SuccessFactors): "Were you referred for
      // this position?" matched title's "position" and got the job title
      // typed in. A question ("?") is never a job-title/company box.
      // Nor is a long sentence without one — confirmed real (UKG/RFA):
      // "Please list all ... tools ... related to this position ..." and
      // "...pay or hourly rate expectations if you are to be offered this
      // position." got the job title. Real Title/Company labels are short.
      if (field.tagName !== "SELECT" && !fieldLabel.includes("?") && fieldLabel.length <= 60) {
        const rawExperienceKey = classifyStructured(field, EXPERIENCE_FIELD_MATCHERS);
        const experienceKey = ["title", "company"].includes(rawExperienceKey) ? rawExperienceKey : null;
        if (experienceKey) {
          const stored = profile?.experience?.[0]?.[experienceKey];
          console.log("[DsAutoapply] generic field recognized as experience field", experienceKey, "stored value:", stored, "->", fieldLabel);
          if (stored) {
            attemptedSignatures.add(signature);
            const filled = setNativeValue(field, stored);
            recordResult(filled ? "filled" : "skipped", fieldLabel, filled ? stored : `Couldn't confirm "${stored}" was actually accepted — please check and fill directly`);
            return;
          }
          // Same "recognized but empty" reasoning as the block above (for
          // FIELD_MATCHERS-level keys) — queue for AI rather than silently
          // giving up, so "AI-fill remaining questions" gets a real shot at
          // inferring the candidate's most recent employer/title from the
          // resume text even with no structured experience entry on file.
          await maybeQueueFieldForClassification(field, signature);
          return;
        }
      }
      // Same gap for education — confirmed real (NYU Langone's SilkRoad
      // "Additional Information"): loose "School" / "Degree" <select>s with
      // no Education section around them, so EDUCATION_FIELD_MATCHERS (used
      // only by the structured scanner) never saw them and they stayed on
      // "Choose One". Short labels only, so "Did you graduate high school?"
      // style questions keep going to the screening/AI paths. Selects and
      // text boxes both go through fillStructuredField (degree synonyms).
      const isPlainNameLabel = !fieldLabel.includes("?") && normalize(fieldLabel).split(" ").filter(Boolean).length <= 4;
      if (isPlainNameLabel && !isInsideEducationOrExperienceSection(field)) {
        const rawEducationKey = classifyStructured(field, EDUCATION_FIELD_MATCHERS);
        const educationKey = ["institution", "degree"].includes(rawEducationKey) ? rawEducationKey : null;
        if (educationKey) {
          const stored = profile?.education?.[0]?.[educationKey];
          console.log("[DsAutoapply] generic field recognized as education field", educationKey, "stored value:", stored, "->", fieldLabel);
          if (stored) {
            attemptedSignatures.add(signature);
            const filled = await fillStructuredField(field, stored, fieldLabel, educationKey, profile?.education?.[0]?.field);
            if (filled) {
              recordResult("filled", fieldLabel, stored);
              return;
            }
            console.log("[DsAutoapply] education field: no matching option for", stored, "— handing to AI:", fieldLabel);
          }
          await maybeQueueFieldForClassification(field, signature);
          return;
        }
      }
      // Confirmed real (Mattel/SmartRecruiters signature block): "Today's
      // Date:" went to the AI, which correctly said the resume can't answer
      // it — it's just the current date, known locally.
      if (field.tagName === "INPUT" && isTodaysDateLabel(fieldLabel)) {
        attemptedSignatures.add(signature);
        // Confirmed real (Snap's Workday, actual HTML): the date is three
        // separate role="spinbutton" inputs (aria-label Month/Day/Year) in
        // a dateInputWrapper. The whole "10/10/2026" string went into the
        // Month box alone, and Workday showed "10/10/1900" — Year never
        // set. Each segment gets its own part, typed (these ignore a bulk
        // value set — see fillStructuredField's spinbutton branch).
        const segments = segmentedDateInputs(field);
        if (segments) {
          const now = new Date();
          const mm = String(now.getMonth() + 1).padStart(2, "0");
          const dd = String(now.getDate()).padStart(2, "0");
          const yyyy = String(now.getFullYear());
          const parts = [
            [segments.month, mm],
            [segments.day, dd],
            [segments.year, yyyy],
          ].filter(([input]) => input);
          for (const [input, value] of parts) {
            attemptedSignatures.add(fieldSignature(input));
            typeCharacterByCharacter(input, value);
            await new Promise((resolve) => setTimeout(resolve, 80));
          }
          const yearNow = segments.year.getAttribute("aria-valuenow") || segments.year.value;
          const shown = segments.day ? `${mm}/${dd}/${yyyy}` : `${mm}/${yyyy}`;
          const ok = String(yearNow) === yyyy;
          recordResult(ok ? "filled" : "skipped", fieldLabel, ok ? shown : `Couldn't confirm today's date (${shown}) was accepted — please check and fill directly`);
          return;
        }
        const today = formatTodayForField(field);
        const filled = setNativeValue(field, today);
        recordResult(filled ? "filled" : "skipped", fieldLabel, filled ? today : `Couldn't confirm "${today}" was actually accepted — please check and fill directly`);
        return;
      }
      console.log("[DsAutoapply] generic field not recognized:", fieldLabel);
      await maybeQueueFieldForClassification(field, signature);
      return;
    }

    if (key === "skills") {
      attemptedSignatures.add(signature);
      const filled = await fillSkillsField(field);
      recordResult(
        filled ? "filled" : "skipped",
        fieldLabel,
        filled ? skillsPreview().join(", ") : "Couldn't fill — check the field manually"
      );
      console.log("[DsAutoapply] generic field (skills)", filled ? "filled" : "fill failed", ":", fieldLabel);
      return;
    }

    if (key === "coverLetter") {
      attemptedSignatures.add(signature);
      // AI generation only makes sense for a plain text box — a <select>
      // or other widget matching "cover letter" in its label (e.g. an
      // attach/skip dropdown) isn't something typeCharacterByCharacter can
      // meaningfully fill, and file inputs are already routed away from
      // this key entirely by the field.type === "file" branch above.
      const isTextBox = field.tagName === "TEXTAREA" || (field.tagName === "INPUT" && (field.type === "text" || field.type === ""));
      if (!isTextBox) {
        recordResult("skipped", fieldLabel, "Cover letter field isn't a plain text box — leaving as-is");
        return;
      }
      await generateAndSuggestCoverLetter(field, fieldLabel);
      return;
    }

    const value = valueForKey(key);
    if (!value) {
      // Confirmed real (Builtin/Zscaler): "Current Title*" matched the
      // currentJobTitle FIELD_MATCHER, but profile.currentJobTitle itself
      // was empty (that's a distinct, separately-filled-in profile field,
      // not derived from the resume/experience entries) — this branch used
      // to just log and give up, WITHOUT calling maybeQueueFieldForClassification
      // the way the "not recognized at all" branch above does. Since
      // "AI-fill remaining questions" only ever considers fields that made
      // it into pendingClassificationItems (populated solely by
      // maybeQueueFieldForClassification), a recognized-but-empty field was
      // silently orphaned from BOTH the deterministic and the AI fallback
      // paths — even after clicking "AI-fill remaining questions", it stayed
      // blank forever, unlike an unrecognized field (e.g. "Current Company"),
      // which the AI could still infer correctly from resume context.
      // No middle name on file means leave it empty — most candidates have
      // none, and the AI pass answered "reddy" (the surname) from the
      // resume (confirmed real: Analog Devices' Workday).
      if (key === "middleName") {
        attemptedSignatures.add(signature);
        recordResult("skipped", fieldLabel, "No middle name on file — left empty");
        return;
      }
      console.log("[DsAutoapply] generic field recognized as", key, "but no data for it, queueing for AI fallback:", fieldLabel);
      await maybeQueueFieldForClassification(field, signature);
      return;
    }

    if (field.tagName === "SELECT") {
      const option = Array.from(field.options).find((o) =>
        normalize(o.textContent).includes(normalize(value))
      );
      if (option) {
        field.value = option.value;
        field.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
        attemptedSignatures.add(signature);
        recordResult("filled", fieldLabel, value);
        console.log("[DsAutoapply] generic field filled:", key, "=", value, "->", fieldLabel);
      } else {
        console.log("[DsAutoapply] generic field recognized as", key, "but no matching <option> for:", value, "->", fieldLabel);
      }
      return;
    }

    if (key === "dateOfBirth") {
      const finalValue = formatDateForField(field, value);
      if (!finalValue) return;
      // fillDateField picks the right technique — most date fields here are
      // masked/segmented text inputs, which need typing simulated
      // character-by-character, but a native <input type="date"> (confirmed
      // real: silently stayed empty when typed into that way) needs its
      // value set directly instead.
      attemptedSignatures.add(signature);
      if (await fillDateField(field, finalValue)) {
        recordResult("filled", fieldLabel, finalValue);
        console.log("[DsAutoapply] generic field filled:", key, "=", finalValue, "->", fieldLabel); extensionFilledSignatures.add(signature);
      } else {
        recordResult("skipped", fieldLabel, "Couldn't enter the date correctly — please set it manually");
      }
      return;
    }

    // A dedicated branch, not the generic fallback below — that one echoes
    // the actual inserted value back into the sidebar's result detail,
    // which would mean dumping the entire multi-paragraph resume text
    // there instead of a short, readable status.
    if (key === "resumeText") {
      const filled = setNativeValue(field, value);
      attemptedSignatures.add(signature);
      recordResult(
        filled ? "filled" : "skipped",
        fieldLabel,
        filled ? "Pasted your resume text" : "Couldn't confirm the resume text was actually accepted — please paste it directly",
      );
      return;
    }

    // Same reasoning as resumeText above — never echo the actual password
    // into the sidebar. Reached only for a password-shaped field that
    // ISN'T a real type="password" input (those are handled earlier, see
    // this function's dedicated type="password" branch) — confirmed real
    // (Wellfound): "Set a Password"/"Confirm Password" fields built as
    // something else entirely, invisible to that type check.
    if (key === "accountPassword") {
      const filled = setNativeValue(field, value);
      attemptedSignatures.add(signature);
      recordResult(
        filled ? "filled" : "skipped",
        fieldLabel,
        filled ? "Filled with the stored account password" : "Couldn't confirm the account password was actually accepted",
      );
      return;
    }

    // Confirmed real (Wellfound's "Set Your Location*" — a searchable
    // city-autocomplete input, not a plain text field): this generic
    // fallback used to always setNativeValue regardless of widget shape,
    // same bug already fixed for structured (education/experience) fields
    // in fillStructuredField (see its own isComboboxField comment) but
    // never applied here. A combobox-shaped field's own validation reverts
    // a raw value set that wasn't actually selected through its real
    // interaction (type, wait for a suggestion, click it) — fillCustomCombobox
    // does that instead of just stuffing text in and hoping it sticks.
    // Confirmed real (Mattel/SmartRecruiters): the country dial-code picker
    // beside the phone number carries the SAME "Phone number" label — the
    // full number got typed into its country search and failed, then went
    // to the AI too. A combobox classified as "phone" is that picker, never
    // the number itself; the dial code is handled separately
    // (fillNearbyCountrySelector), so leave it alone here.
    if (key === "phone" && isComboboxField(field)) {
      // Confirmed real (Alten's Greenhouse): "By selecting YES, I consent to
      // receive recruiting SMS messages ... at the phone number provided"
      // read as "phone" and was marked done here, so the dropdown scan's
      // SMS-consent rule (always Yes) never saw it. Left untouched for that
      // scan instead.
      if (matchRadioQuestion(normalize(fieldLabel))?.key === "smsConsent") return;
      attemptedSignatures.add(signature);
      queuedFieldSignatures.add(signature);
      return;
    }
    // Address-lookup search boxes (Ford's Oracle Recruiting Street / ZIP):
    // only a suggestion that IS this address counts — never the closest
    // match, which was another town's "123 MAIN ST, AKRON, IOWA", or a
    // neighbouring ZIP.
    if (isComboboxField(field) && (key === "addressStreet" || key === "addressPostalCode")) {
      attemptedSignatures.add(signature);
      const picked = await fillAddressLookupCombobox(field, key, value, fieldLabel);
      recordResult(
        picked ? "filled" : "skipped",
        fieldLabel,
        picked ||
          (key === "addressPostalCode"
            ? `ZIP ${value} isn't among the suggestions for this city/county — check the ZIP saved on the profile`
            : `No suggestion matches "${value}" in ${profile?.addressCity || "the saved city"} — please enter the street directly`),
      );
      return;
    }
    if (isComboboxField(field)) {
      let filled = await fillCustomCombobox(field, value, fieldLabel);
      // Confirmed real (Seagate's SAP SuccessFactors "Employer Country"): the
      // first try read ANOTHER dropdown's still-open 3-option list, then a
      // 100-country page without "United States" (SAP pages long lists until
      // you type). Close whatever is open and retry once, typing the search.
      if (!filled) {
        dismissOpenCombobox(field);
        await new Promise((resolve) => setTimeout(resolve, 300));
        filled = await fillCustomCombobox(field, value, fieldLabel, searchPrefixFor(value));
        if (filled) console.log("[DsAutoapply] combobox filled on the retry (closed the open list, typed the search):", fieldLabel, "->", value);
      }
      attemptedSignatures.add(signature);
      recordResult(filled ? "filled" : "skipped", fieldLabel, filled ? value : "Couldn't find a matching option");
      return;
    }

    // A bare dial-code prefix (e.g. "+1") is the widget's OWN state, not
    // something to overwrite — setNativeValue with just the digits would
    // silently drop the country code the widget had already set up.
    // Preserving it and appending the digits keeps the field as
    // "+1XXXXXXXXXX" instead of losing the "+1" entirely. Confirmed real
    // (Recruitee): the ONLY case this was built for — one combined field,
    // no separate country control anywhere else on the form, so the dial
    // code has nowhere else to live.
    //
    // Confirmed real, serious (KKR/Greenhouse): NOT every bare-prefix phone
    // widget is that shape — this form pairs the number field with its OWN
    // separate, visible "Country" dial-code selector right next to it
    // (findNearbyCountrySelector below already detects and fills that
    // selector on its own). Appending onto the field's bare "+1" here too
    // produced a visibly duplicated "+1 813-604-0929" sitting right next to
    // a Country dropdown that already reads "+1" — and the widget then
    // rejected the resulting value outright ("didn't stick", confirmed via
    // console log), consistent with this specific widget expecting its
    // number input to hold just the raw national digits, with the dial
    // code owned entirely by the separate selector. Skip the preserve-and-
    // append behavior whenever a nearby selector already exists to own the
    // dial code — only the single-field shape actually needs it.
    // Confirmed real, serious (Workday): the append-onto-a-bare-prefix case
    // above isn't the only way a nearby country selector's dial code ends
    // up duplicated — here the field started EMPTY (no bare prefix to
    // append onto at all), but the STORED value itself already carried a
    // leading "+1" (profile.phone was saved with the country code), and
    // that went straight into a plain "Phone Number" field whose own
    // validation expects just the national number — rejected outright
    // ("Enter a valid format for Phone Number"). Stripping a recognized
    // leading country code from the value itself, not just from the
    // append path, covers both shapes with the same nearby-selector check.
    // Phone: with a separate country-code picker beside the field
    // (Workday, SmartRecruiters), the code goes in the picker and this field
    // gets only the plain national number ("8136040929") — a "+1" here is
    // rejected ("Enter a valid format for Phone Number"). With no picker
    // (one combined field), the full stored number goes in as-is
    // ("+1 (813) 604-0929"), replacing any bare "+1" prefix already there.
    // react-phone-number-input (ADP) — see fillReactPhoneInput; anything it
    // can't confirm falls through to the usual path below.
    if (key === "phone" && field.classList?.contains("PhoneInputInput")) {
      const shown = await fillReactPhoneInput(field);
      if (shown) {
        attemptedSignatures.add(signature);
        extensionFilledSignatures.add(signature);
        console.log("[DsAutoapply] generic field filled: phone (country picked in the widget) =", shown, "->", fieldLabel);
        recordResult("filled", fieldLabel, shown);
        return;
      }
      console.log("[DsAutoapply] phone widget fill didn't confirm — falling back to the usual phone fill:", fieldLabel);
    }
    const hasCodePicker = key === "phone" && !!findNearbyCountrySelector(field);
    const finalValue =
      key !== "phone" ? value : hasCodePicker ? nationalPhoneDigits() || value : (profile?.phone || "").trim() || value;
    // Confirmed real (Mattel/SmartRecruiters "Confirm your email"): a
    // one-shot value set read back fine at that moment, but the field was
    // empty (and flagged invalid) afterwards — while real key-by-key typing
    // (tested live) stuck. Confirmation fields are the classic place for
    // anti-paste guards, so type these like a person and re-check shortly.
    const isConfirmationField = key === "email" && /\b(confirm|re ?enter|retype|repeat|verify|verification)\b/.test(normalize(fieldLabel));
    let filled;
    if (isConfirmationField) {
      typeCharacterByCharacter(field, finalValue);
      await new Promise((resolve) => setTimeout(resolve, 400));
      filled = (field.value || "").trim() === finalValue.trim();
    } else {
      filled = setNativeValue(field, finalValue);
    }
    attemptedSignatures.add(signature);
    if (filled) {
      console.log("[DsAutoapply] generic field filled:", key, "=", finalValue, "->", fieldLabel); extensionFilledSignatures.add(signature);
      recordResult("filled", fieldLabel, finalValue);
    } else {
      console.log("[DsAutoapply] generic field fill didn't stick (even after retry):", key, "=", finalValue, "->", fieldLabel);
      recordResult("skipped", fieldLabel, `Couldn't confirm "${finalValue}" was actually accepted — please check and fill directly`);
    }
    if (key === "phone") await fillNearbyCountrySelector(field);
  }

  // Clears every per-field dedup/queue tracker and the sidebar's own
  // display state — used only when a genuinely new application context is
  // detected (see below), never on an ordinary re-click of "Fill this
  // application" on the SAME form, where attemptedSignatures existing is
  // exactly what lets a manual clear stick instead of being silently
  // refilled.
  // Clears just the DISPLAY — fieldResults/counters/rendered DOM. Split out
  // from resetFillState below so the message listener can call this alone
  // when a non-top frame relays a reset: only the frame that actually did
  // the scanning should have its OWN dedup/queue trackers cleared (they're
  // per-frame state, unrelated to which frame the display happens to live
  // in), but the display itself only ever exists in the top frame.
  function resetDisplayLocal() {
    fieldResults.length = 0;
    filledCount = 0;
    skippedCount = 0;
    suggestRows.clear();
    renderSuggestList();
    const resultsContainer = sidebarShadow?.querySelector("#dsautoapply-ai-results");
    if (resultsContainer) resultsContainer.innerHTML = "";
    renderFieldResults();
    updateSidebarCounter();
  }

  function resetFillState() {
    attemptedSignatures.clear();
    attemptedFieldElements.clear();
    queuedFieldSignatures.clear();
    queuedRadioGroupNames.clear();
    attemptedRadioGroups.clear();
    attemptedCheckboxGroups.clear();
    queuedCheckboxGroupNames.clear();
    pendingClassificationItems = [];
    // Same dispatch pattern as recordResult — the display lives in the top
    // frame now, so a non-top frame relays the clear instead of touching a
    // local fieldResults array that recordResult never populates there in
    // the first place (it always relays too).
    if (window.self !== window.top) {
      window.top.postMessage({ source: "dsautoapply-extension", type: "remote-reset-results" }, "*");
      return;
    }
    resetDisplayLocal();
  }

  // Confirmed real (Greenhouse's MyGreenhouse candidate portal): clicking a
  // different job from a browse-jobs list opens a NEW "Apply for this job"
  // modal whose fields share the exact same name/id/label as the PREVIOUS
  // job's modal (same form template, reused across every job) — so their
  // computed signatures collide with ones already in attemptedSignatures
  // from the first application, and the second modal's fields got silently
  // skipped as "already handled" even though they were genuinely empty.
  // Signatures alone can't tell "same field, different job" apart from
  // "same field, re-rendered" (the scenario attemptedSignatures exists to
  // survive) — but DOM node IDENTITY can: if every currently-visible field
  // is a node this session has never seen before, that's a freshly-mounted
  // form, not the same one persisting, and it's safe to start over.
  function resetFillStateIfNewContext(fields) {
    if (fields.length === 0) return;
    const anyPreviouslySeen = fields.some((f) => seenFields.has(f));
    if (!anyPreviouslySeen && attemptedSignatures.size > 0) {
      console.log("[DsAutoapply] all", fields.length, "field(s) are unseen DOM nodes — new application context detected, resetting fill state");
      resetFillState();
    }
  }

  // True while a scanAndFill pass is actively running — lets the "new
  // fields detected" MutationObserver (see init()) tell the difference
  // between fields that appeared because the PAGE changed (a multi-step
  // form advancing, worth prompting a re-fill for) and fields that
  // appeared because THIS pass itself just clicked "Add Education"/"Add
  // Position" to reveal a repeated entry. Confirmed real: without this,
  // every "Fill this application" click immediately re-triggered its own
  // "New fields detected — click Fill again" prompt, since revealing
  // entries is a normal, expected part of every fill pass.
  let fillInProgress = false;
  // Confirmed real, serious (KKR/Greenhouse): scanAndFill had no
  // reentrancy guard at all — the candidate profile, EEO, and
  // resume-version fetches each independently call scanAndFill(document)
  // the moment they resolve, and if an earlier call was still deep inside
  // a slow combobox's search poll (School/Degree/Discipline can each wait
  // up to 5 seconds) when a later one fired, both ran FULLY IN PARALLEL
  // over the exact same fields — two independent passes clicking/typing/
  // searching the same combobox at once, stepping on each other's open/
  // close/search state. This is why the identical interaction worked
  // reliably in an isolated standalone test (guaranteed to run exactly
  // once) but failed unpredictably here, and why it was a DIFFERENT field
  // each time (whichever one happened to be mid-search when a second pass
  // started was the one that got corrupted that run). Queuing at most one
  // pending rerun — instead of either dropping it or letting it run
  // immediately alongside the current pass — means new data that arrives
  // mid-fill still gets picked up once the current pass actually finishes,
  // without ever running two passes at the same time.
  let rerunQueued = false;

  // Confirmed real, recurring (Carrier's Workday): the saved draft had
  // Country = India; correcting it to the profile's United States makes
  // Workday REBUILD the whole address section for the new country — fresh,
  // empty Address Line 1 / City / State / Postal Code — after this pass had
  // already handled (and marked attempted) the old ones, so they stayed
  // empty. Once the rebuild settles, forget those address fields and run
  // another pass; scanAndFill queues it if one is still running.
  const ADDRESS_REFILL_KEYS = ["addressStreet", "fullAddress", "addressCity", "addressState", "addressPostalCode"];
  let addressRefillScheduled = false;
  function scheduleAddressRefillAfterCountryChange() {
    if (addressRefillScheduled) return;
    addressRefillScheduled = true;
    setTimeout(() => {
      addressRefillScheduled = false;
      let cleared = 0;
      for (const el of deepQueryAll(document, "input, select, textarea, button, [role='combobox']")) {
        if (ADDRESS_REFILL_KEYS.includes(classify(el)) && attemptedSignatures.delete(fieldSignature(el))) cleared++;
      }
      console.log("[DsAutoapply] address section rebuilt after the country change — refilling", cleared, "address field(s)");
      scanAndFill(document);
    }, 1500);
  }

  // An explicit "Fill this application" click: fields the extension filled
  // earlier that are now EMPTY get filled again — confirmed real (Ford's
  // Oracle Recruiting: "Profile successfully imported" re-populated the form
  // and wiped First/Last Name after they were filled). Automatic re-scans
  // still leave emptied fields alone (a manual clear sticks); clicking Fill
  // is the user asking for the form to be filled.
  function manualFill(root) {
    let cleared = 0;
    for (const field of deepQueryAll(root, "input, textarea")) {
      const signature = fieldSignature(field);
      if (!field.value && extensionFilledSignatures.has(signature) && attemptedSignatures.delete(signature)) cleared++;
    }
    if (cleared) console.log("[DsAutoapply] Fill clicked —", cleared, "field(s) the extension filled earlier are now empty; filling them again");
    // An explicit Fill click lifts a previous Stop/Pause.
    if (fillControl.stopped || fillControl.paused) setFillControl({ stopped: false, paused: false }, { relay: false });
    return scanAndFill(root);
  }

  async function scanAndFill(root) {
    // After Stop, the automatic re-scans (page changes, new fields) stay off
    // until the user clicks Fill again (manualFill clears the flag).
    if (fillControl.stopped) return;
    if (fillInProgress) {
      rerunQueued = true;
      return;
    }
    fillInProgress = true;
    setBusy("fill", true);
    try {
      resetFillStateIfNewContext(deepQueryAll(root, "input, select, textarea, button"));
      // SAP-style upload tiles go first — see uploadTilesBeforeFilling.
      await uploadTilesBeforeFilling();
      // Dayforce's Import Resume rebuilds the form — import first (see
      // importResumeFirstOnDayforce). Does nothing on any other site.
      await importResumeFirstOnDayforce();

      // Runs before the generic per-field loop below so that, by the time it
      // reaches an education/experience field, it already has a value and is
      // skipped there — rather than the generic loop queueing it for AI
      // classification first and then this section filling it a moment later,
      // which would leave a stale AI suggestion offering to overwrite a
      // correct value that's already in the field.
      await fillEducationAndExperience();
      await fillCertifications();
      await fillLanguages();
      await fillWebsites();
      await fillOracleExperienceTiles();

      const fields = deepQueryAll(root, "input, select, textarea");
      for (const field of fields) {
        if (field.type === "hidden" || field.disabled) continue;
        // Deliberately NOT gated on seenFields here — that only tracks DOM
        // node identity for resetFillStateIfNewContext's "is this a fresh
        // modal" check below. Gating the actual fill attempt on it used to
        // mean a second explicit "Fill this application" click (sidebar or
        // popup) silently skipped every field it had ever looked at before,
        // even ones still empty because they failed the first time (no data,
        // no matching <option>, not yet classified) — confirmed real: only
        // fillWebsites()/fillEducationAndExperience()/fillCertifications()/
        // fillLanguages() above, which never had this gate, actually re-ran on a second
        // click. fillField()'s own attemptedSignatures + field.value checks
        // already prevent clobbering anything genuinely already filled or
        // edited by hand, so this loop doesn't need a second, cruder gate on
        // top of that.
        seenFields.add(field);
        await fillField(field);
      }
      await scanAndFillRadioGroups(root);
      await scanAndFillCheckboxGroups(root);
      await scanAndFillExperienceDatePickers(root);
      await scanAndFillUi5DatePickers();
      await scanAndFillGenericComboboxes(root);
      await scanAndFillAdpDropdowns();
      await scanAndFillButtonToggleGroups(root);
      await runClassificationPass();
      await flagUnreachableResumeUploadIfNeeded();
      scheduleWipedFieldRecheck();
    } catch (error) {
      if (error !== FILL_STOPPED) throw error;
      console.log("[DsAutoapply] fill stopped by the user");
      rerunQueued = false;
    } finally {
      fillInProgress = false;
      setBusy("fill", false);
      if (rerunQueued && !fillControl.stopped) {
        rerunQueued = false;
        scanAndFill(root);
      }
    }
  }

  // Confirmed real, recurring (Ford's Oracle Recruiting): "Import profile"
  // finishes AFTER the fill and wipes First/Last Name. A few seconds after a
  // pass, any text field the extension itself filled that is now empty is
  // filled again — the user wants these overridden. Two checks (4s, 10s),
  // only armed once per fill so it can't loop.
  // Confirmed real (Workable): the hidden city/postcode/country boxes behind
  // the Address autocomplete are emptied by the page after EVERY fill, so
  // this refilled them forever — each round re-ran the whole fill and
  // appended "Dallas, 75201, United States" to the Address box again. A
  // field gets at most 2 automatic refills; an explicit Fill click
  // (manualFill) is unaffected.
  const MAX_AUTO_REFILLS = 2;
  const autoRefillCounts = new Map();
  let wipedRecheckArmed = false;
  function scheduleWipedFieldRecheck() {
    if (wipedRecheckArmed || extensionFilledSignatures.size === 0) return;
    wipedRecheckArmed = true;
    const check = (last) => {
      let cleared = 0;
      for (const field of deepQueryAll(document, "input, textarea")) {
        const signature = fieldSignature(field);
        if (field.value || !extensionFilledSignatures.has(signature)) continue;
        const refills = autoRefillCounts.get(signature) || 0;
        if (refills >= MAX_AUTO_REFILLS) continue;
        if (attemptedSignatures.delete(signature)) {
          autoRefillCounts.set(signature, refills + 1);
          cleared++;
        }
      }
      if (cleared) {
        console.log("[DsAutoapply]", cleared, "field(s) the extension filled were emptied by the page — filling them again");
        scanAndFill(document);
      }
      if (last) wipedRecheckArmed = false;
    };
    setTimeout(() => check(false), 4000);
    setTimeout(() => check(true), 10000);
  }

  // Resolves the overall question a group of radios/checkboxes is asking.
  // Real forms vary a LOT here (confirmed across three different ATS
  // platforms this session), so this tries three strategies in order,
  // each only used if the previous one comes up empty:
  //
  // 1. Nested fieldset -> legend (Workday: the legend can sit in an OUTER
  //    fieldset than the one immediately wrapping the options — walk up
  //    through nested fieldsets, not just the nearest one).
  // 2. Smallest container holding every option, with each option's own
  //    label text stripped out of it (Ashby: the question's own <label>
  //    is a direct child of the same fieldset as the options, no <legend>
  //    at all — this still finds it since it's a descendant of that
  //    shared container).
  // 3. One level further up from that container, same strip (Lever: the
  //    question text is a SIBLING of the options wrapper, not a
  //    descendant of it at all).
  function groupQuestionText(items) {
    const lever = leverQuestionText(items[0]);
    if (lever) return lever;

    // ARIA radiogroup's own label — confirmed real (Ford's Oracle Recruiting
    // pills: <ul role="radiogroup" aria-label="<the question>"> around
    // <button role="radio">). Text-stripping returned Oracle's validation
    // message "this info is required" instead.
    const radioGroup = items[0]?.closest?.('[role="radiogroup"]');
    if (radioGroup && items.every((r) => radioGroup.contains(r))) {
      const labelled = (radioGroup.getAttribute("aria-labelledby") || "")
        .split(/\s+/)
        .map((id) => id && document.getElementById(id)?.textContent?.trim())
        .filter(Boolean)
        .join(" ");
      const own = (radioGroup.getAttribute("aria-label") || "").trim() || labelled;
      if (own.length >= 3) return own;
    }

    let node = items[0].closest("fieldset");
    while (node) {
      const legend = node.querySelector("legend");
      if (legend?.textContent?.trim()) return legend.textContent.trim();
      node = node.parentElement?.closest("fieldset") || null;
    }

    const optionTexts = items.map((r) => normalize(labelForField(r) || r.value || ""));
    // Text with a space between every text node — confirmed real (Rippling,
    // Lever): option labels rendered in adjacent elements have no whitespace
    // between them, so textContent read "LinkedInIndeedGlassdoor..." as one
    // word, none of the whole-word option strips below could remove them,
    // and that run-together string (>= 10 chars) was returned as the
    // "question" instead of climbing on to the real one.
    function spacedText(container) {
      const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
      const parts = [];
      for (let n = walker.nextNode(); n; n = walker.nextNode()) parts.push(n.textContent);
      return parts.join(" ");
    }
    function strippedText(container) {
      if (!container) return "";
      let text = normalize(spacedText(container));
      // Whole words only — a raw substring replace turned "will you now or
      // in the future require sponsorship" into "will you w or ..." by
      // stripping the "no" option out of "now" (confirmed on Mattel).
      for (const opt of optionTexts) {
        if (opt) text = ` ${text} `.replace(` ${opt} `, " ").trim();
      }
      return text.trim();
    }

    // composedParent/composedContains (not parentElement/contains) so this
    // also climbs out of shadow roots — SmartRecruiters' <spl-radio>s sit
    // inside one, with the question text outside it.
    let container = composedParent(items[0]);
    while (container && !items.every((r) => composedContains(container, r))) {
      container = composedParent(container);
    }
    let text = strippedText(container);
    if (text.length >= 10) return text;

    let outer = container ? composedParent(container) : null;
    for (let i = 0; i < 3 && outer; i++) {
      text = strippedText(outer);
      if (text.length >= 10) return text;
      outer = composedParent(outer);
    }

    return text;
  }

  // The employer a "have you worked for X?" question names, or null when it
  // only says "this company"/"us"/"our organization" (then the picked job's
  // company is the right target). "Boston University (BU)?" -> "Boston
  // University"; "Genpact in any capacity?" -> "Genpact".
  function companyNamedInQuestion(questionText) {
    const match = (questionText || "").match(
      /\b(?:work(?:ed)?|been employed|employed)\s+(?:for|at|by)\s+(.+?)\s*(?:\(|\?|,|\bin any\b|\bor any\b|\bor its\b|\bincluding\b|\bas an?\b|\bbefore\b|\bpreviously\b|\bin the past\b|\bagain\b|$)/i,
    );
    const name = match?.[1]?.replace(/^(?:the)\s+/i, "").trim();
    if (!name || name.length < 2) return null;
    if (/^(?:this|our|us|we|the)\b|^(?:company|organization|organisation|employer|firm)$/i.test(name)) return null;
    return name;
  }

  // Deterministic (no AI) answer for a matched radio-question key, sourced
  // from stored preferences (Settings → Screening Questions) or, for
  // "worked here before," derived per-application from resume history —
  // never stored, genuinely computed each time against the current job.
  function radioAnswerForKey(key, questionText = "") {
    // Consent to recruiting SMS/text messages — always Yes (user's rule).
    if (key === "smsConsent") return true;
    // Enrolled now only if an education entry ends in the future; with no
    // future end date on file (graduated, or no dates), No.
    if (key === "currentlyEnrolled") {
      const now = Date.now();
      return (profile?.education || []).some((e) => e.endDate && new Date(e.endDate).getTime() > now);
    }
    if (key === "workedHereBefore") {
      // The question naming the employer itself beats the picked job's
      // company — confirmed real (Boston University's SilkRoad form, "Have
      // you previously worked for Boston University (BU)?"): the picked job
      // didn't match the page, reconcileJobWithPage cleared companyName,
      // and the question went unanswered though it names the company.
      const targetCompany = companyNamedInQuestion(questionText) || pendingHandoff?.companyName;
      if (!targetCompany) return null;
      // Confirmed real bug: this used to bail out to null ("can't answer")
      // whenever experience was empty, even though an empty work history
      // is itself a confident "No" — you can't have worked at this
      // specific company if you've never worked anywhere at all. Only a
      // genuinely missing company NAME (not missing history) should stay
      // unanswerable.
      if (!profile?.experience?.length) return false;
      const target = normalize(targetCompany);
      if (!target) return null;
      const worked = profile.experience.some((exp) => {
        const company = normalize(exp.company || "");
        return company && (company.includes(target) || target.includes(company));
      });
      return worked;
    }

    // Computed straight from the profile, not a stored preference — the
    // question is really "is the candidate's age >= 18", and we already
    // have the one piece of data that answers it directly. Confirmed real
    // bug: this read profile.dateOfBirth (a field
    // name our model doesn't have), but Candidate.model.js stores it as `dob` — valueForKey's own
    // "dateOfBirth" case already reads profile.dob correctly — so this
    // returned null for every candidate, even one with a DOB set, and every
    // "Are you 18 years of age or older?" came back "Recognized, but no
    // stored preference set yet" (Workday/3M).
    if (key === "atLeast18") {
      // No DOB on file defaults true rather than leaving it unanswered —
      // every candidate on this platform is placed as an experienced
      // professional (years of real work history on their resume), so
      // "under 18" is not a realistic case here, unlike questions (visa
      // sponsorship, security clearance) where the true answer genuinely
      // varies per candidate. Still overridden by a real DOB below when one
      // exists.
      if (!profile?.dob) return true;
      const dob = new Date(profile.dob);
      if (Number.isNaN(dob.getTime())) return true;
      const now = new Date();
      let age = now.getFullYear() - dob.getFullYear();
      const hadBirthdayThisYear =
        now.getMonth() > dob.getMonth() ||
        (now.getMonth() === dob.getMonth() && now.getDate() >= dob.getDate());
      if (!hadBirthdayThisYear) age -= 1;
      return age >= 18;
    }

    // Disclosure questions where "No" is the answer for virtually every
    // candidate — a fixed default, not derived from profile data.
    if (key === "relativeEmployedHere" || key === "governmentEmployment" || key === "activeClearance") return false;

    // Categories the AI classifier (Backend's classify-fields) assigns to a
    // yes/no question no fixed matcher above recognized — see
    // KNOWN_FIELD_KEYS there for exactly what qualifies. Restrictive
    // covenants, conflicts of interest and similar disclosures answer No;
    // eligibility/consent/acceptance-of-conditions questions answer Yes.
    // Never used for skills/experience/credential questions (the model is
    // told to return null for those, which go to the resume-reading pass).
    if (key === "defaultNoDisclosure") return false;
    if (key === "defaultYesEligibility" || key === "consentToRecording") return true;

    const prefs = jobPreferences || {};

    // Defaults to Yes unless explicitly set to false in Settings — most
    // candidates are applying to jobs in their own country and are
    // eligible by default; this only answers No if the user has actively
    // told us otherwise, rather than staying unanswered forever just
    // because the preference was never touched in Settings.
    if (key === "workAuthorized") {
      const v = prefs.workAuthorized;
      return typeof v === "boolean" ? v : true;
    }

    // "Are you authorized to work ... WITHOUT sponsorship (now / in the
    // future)?" — confirmed real (Zipline's Greenhouse form): the reverse of
    // "do you need sponsorship?". Yes only when no sponsorship is needed;
    // with nothing saved, the needs-sponsorship default (Yes) makes it No.
    if (key === "authorizedWithoutSponsorship") {
      const needs = radioAnswerForKey("visaSponsorshipNeeded", questionText);
      return needs === null ? null : !needs;
    }
    if (key === "visaSponsorshipNeeded" || key === "willingToRelocate") {
      const v = prefs[key];
      if (typeof v === "boolean") return v;
      // The user's explicit default: with no sponsorship answer saved on the
      // candidate's EEO profile, "needs sponsorship?" is answered Yes.
      if (key === "visaSponsorshipNeeded") return true;
      return null;
    }
    return null;
  }

  // Screening questions (work auth, relocation, age, etc.) don't always
  // render as radios or a custom combobox button — confirmed real: the same
  // question type also shows up as a plain native <select>. Checked against
  // the SAME RADIO_MATCHERS/radioAnswerForKey logic used for those other
  // widget shapes, so it doesn't matter which one a given site happens to
  // use. Returns true if this field was a recognized screening question at
  // all (whether or not it could actually be filled) — false only means
  // "not a screening question," so the caller knows whether to fall through
  // to generic AI classification instead.
  // Resolves a stored value against a field's ACTUAL rendered option texts —
  // exact/synonym match first (quickMatch, when the caller has one), falling
  // back to aiPickBestOption (the same AI dropdown-matching already used for
  // custom comboboxes via waitForBestMatchingOption) whenever that comes up
  // empty. Confirmed real gap this closes: native <select>/radio widgets
  // previously had ONLY the hardcoded synonym lists — a gender dropdown
  // offering "Man"/"Woman" instead of "Male"/"Female" worked by luck of
  // being in that list, but a "Race" option worded differently than the
  // stored value ("Asian" vs. "Asian (incl. Indian subcontinent)"), or any
  // stored value with no synonym list at all (veteran status, ethnicity),
  // had nothing to fall back to and just gave up. Never invents an option
  // that wasn't actually offered — aiPickBestOption is scoped to exactly the
  // option texts passed in.
  // Exact option first, then whole-word, then the old loose containment —
  // a stored "No" must pick "No", never "Choose not to disclose" just
  // because that option happens to be listed first (confirmed real shape:
  // Rippling's Yes / No / Choose not to disclose).
  function quickOptionMatch(optionTexts, normStored) {
    if (!normStored) return null;
    return (
      optionTexts.find((t) => normalize(t) === normStored) ||
      optionTexts.find((t) => containsWholeWords(normalize(t), normStored)) ||
      optionTexts.find((t) => normalize(t).includes(normStored) || normStored.includes(normalize(t))) ||
      null
    );
  }

  async function resolveOptionMatch(fieldLabel, storedValue, optionTexts, quickMatch) {
    if (quickMatch) return quickMatch;
    if (!storedValue || optionTexts.length === 0) return null;
    return aiPickBestOption(fieldLabel, storedValue, optionTexts);
  }

  async function fillScreeningSelect(field, signature, fieldLabel) {
    if (fieldLabel.length > MAX_QUESTION_LABEL_LENGTH) return false;
    const questionText = normalize(fieldLabel);
    console.log(
      "[DsAutoapply] fillScreeningSelect checking native <select>:",
      fieldLabel,
      "-> normalized:",
      questionText,
      "gender match:",
      isGenderIdentityQuestion(questionText),
      "disability match:",
      isDisabilityQuestion(questionText),
    );

    if (isGenderIdentityQuestion(questionText)) {
      const optionTexts = Array.from(field.options).map((o) => o.textContent.trim()).filter(Boolean);
      console.log("[DsAutoapply] gender select — stored profile.gender:", profile?.gender, "options:", optionTexts);
      const suggestion = await resolveOptionMatch(fieldLabel, profile?.gender, optionTexts, bestGenderOptionText(optionTexts));
      if (suggestion) {
        renderStoredValueSuggestion(fieldLabel, suggestion, () => {
          const option = Array.from(field.options).find((o) => o.textContent.trim() === suggestion);
          if (option) {
            field.value = option.value;
            field.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
            recordResult("filled", fieldLabel, `${suggestion} (from your profile, reviewed)`);
          }
        });
        recordResult("skipped", fieldLabel, "Suggested from your profile — review above and click Insert");
      } else {
        recordResult("skipped", fieldLabel, "Gender identity question — no matching option found for your stored profile value, please answer directly");
      }
      return true;
    }

    if (isDisabilityQuestion(questionText)) {
      const optionTexts = Array.from(field.options).map((o) => o.textContent.trim()).filter(Boolean);
      console.log("[DsAutoapply] disability select — stored eeoProfile.disability:", eeoProfile?.disability, "options:", optionTexts);
      const suggestion = await resolveOptionMatch(
        fieldLabel,
        eeoDisabilityText(),
        optionTexts,
        bestDisabilityOptionText(optionTexts),
      );
      if (suggestion) {
        renderStoredValueSuggestion(fieldLabel, suggestion, () => {
          const option = Array.from(field.options).find((o) => o.textContent.trim() === suggestion);
          if (option) {
            field.value = option.value;
            field.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
            recordResult("filled", fieldLabel, `${suggestion} (from the candidate's EEO profile, reviewed)`);
          }
        });
        recordResult("skipped", fieldLabel, "Suggested from the candidate's EEO profile — review above and click Insert");
      } else {
        recordResult("skipped", fieldLabel, "Voluntary demographic question — no disability status set in the candidate's EEO profile, please answer directly");
      }
      return true;
    }

    // Confirmed real (Precision Solutions' iCIMS EEO page): a select labelled
    // just "Veteran" (No / Yes / Opt Out) — the sensitive-question patterns
    // want "veteran status"/"protected veteran", so it fell through every
    // branch and was silently skipped. Same saved-answer pick (default: not
    // a protected veteran) and same review card as Disability above.
    if (isVeteranQuestion(questionText) && !isSensitiveSelfIdQuestion(questionText)) {
      const optionTexts = Array.from(field.options).map((o) => o.textContent.trim()).filter(Boolean);
      const suggestion = bestVeteranOptionText(optionTexts);
      console.log("[DsAutoapply] veteran select — saved:", eeoVeteranStatusText(), "options:", optionTexts, "-> pick:", suggestion);
      if (suggestion) {
        // Filled directly — same standing rule as the dropdown version.
        const option = Array.from(field.options).find((o) => o.textContent.trim() === suggestion);
        if (option) {
          field.value = option.value;
          field.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
          attemptedSignatures.add(signature);
          recordResult("filled", fieldLabel, `${suggestion} (from the candidate's EEO profile)`);
        }
      } else {
        recordResult("skipped", fieldLabel, "Veteran question — no matching option for the saved answer, please answer directly");
      }
      return true;
    }

    if (isSensitiveSelfIdQuestion(questionText)) {
      const stored = sensitiveSelfIdSingleValue(questionText);
      const optionTexts = Array.from(field.options).map((o) => o.textContent.trim()).filter(Boolean);
      const normStored = stored ? normalize(stored) : "";
      const quickMatch = stored
        ? quickOptionMatch(optionTexts, normStored)
        : null;
      // Race: the fixed rule in pickRaceOptionText, never the AI.
      const matchedOption = isRaceOnlyQuestion(questionText)
        ? pickRaceOptionText(optionTexts)
        : await resolveOptionMatch(fieldLabel, stored, optionTexts, quickMatch);
      if (matchedOption) {
        const insertOption = () => {
          const option = Array.from(field.options).find((o) => o.textContent.trim() === matchedOption);
          if (option) {
            field.value = option.value;
            field.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
            recordResult("filled", fieldLabel, `${matchedOption} (from the candidate's EEO profile, reviewed)`);
          }
        };
        if (isRaceOrEthnicityQuestion(questionText)) {
          insertOption();
        } else {
          renderStoredValueSuggestion(fieldLabel, matchedOption, insertOption);
          recordResult("skipped", fieldLabel, "Suggested from the candidate's EEO profile — review above and click Insert");
        }
        return true;
      }
      recordResult("skipped", fieldLabel, "Voluntary demographic question — left for you to answer directly");
      return true;
    }

    if (isReferralSourceQuestion(questionText)) {
      const optionTexts = Array.from(field.options).map((o) => o.textContent.trim()).filter(Boolean);
      const choice = pickReferralSourceOption(optionTexts);
      const option = choice ? Array.from(field.options).find((o) => o.textContent.trim() === choice) : null;
      if (!option) {
        recordResult("skipped", fieldLabel, "No Careers or LinkedIn option offered — please choose directly");
        return true;
      }
      field.value = option.value;
      field.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
      attemptedSignatures.add(signature);
      recordResult("filled", fieldLabel, choice);
      return true;
    }

    const matcher = matchRadioQuestion(questionText);
    if (!matcher) return false;

    const answer = radioAnswerForKey(matcher.key, questionText);
    if (answer === null) {
      recordResult("skipped", fieldLabel, "Recognized, but no stored preference set yet");
      return true;
    }

    const wantedText = answer ? "yes" : "no";
    // A clearance-LEVEL list ("Active Secret ... / None - No Currently
    // Active Clearances") has no Yes/No — its "None" option is the No.
    const clearancePick = matcher.key === "activeClearance" ? pickNoClearanceOption(Array.from(field.options).map((o) => o.textContent)) : null;
    const option = Array.from(field.options).find((o) => {
      const label = normalize(o.textContent);
      if (clearancePick) return o.textContent === clearancePick;
      return label === wantedText || label.startsWith(wantedText);
    });
    if (!option) {
      // Confirmed real (Precision Solutions' iCIMS "Willing to Relocate?"):
      // the hidden <select> holds only an empty option — Yes/No live in
      // iCIMS's own dropdown widget next to it. Pick there instead.
      if (isIcimsCustomDropdown(field)) {
        const widgetTexts = [...document.querySelectorAll(`#${CSS.escape(field.id)}_dropdown-results li`)].map((li) => li.textContent.trim());
        const widgetPick = matcher.key === "activeClearance" ? pickNoClearanceOption(widgetTexts) : answer ? "Yes" : "No";
        if (widgetPick && (await fillIcimsCustomDropdown(field, widgetPick, fieldLabel))) {
          attemptedSignatures.add(signature);
          recordResult("filled", fieldLabel, widgetPick);
          return true;
        }
      }
      recordResult("skipped", fieldLabel, "Couldn't find a matching Yes/No option");
      return true;
    }

    field.value = option.value;
    field.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
    attemptedSignatures.add(signature);
    recordResult("filled", fieldLabel, answer ? "Yes" : "No");
    return true;
  }

  // Confirmed real, serious (Mattel/SmartRecruiters): every Yes/No question
  // on the form is a Web Component — <spl-radio role="radio" label="Yes"
  // aria-checked="false"> inside shadow DOM — not an <input type="radio">.
  // Every radio scan here only queried input[type="radio"], so all of them
  // (18+, sponsorship, work authorization, disability, veteran...) were
  // invisible. These helpers let the existing radio flow treat both shapes
  // the same way.
  function isAriaRadio(el) {
    return !!el && el.tagName !== "INPUT" && el.getAttribute?.("role") === "radio";
  }

  function isRadioChecked(radio) {
    return radio.checked === true || radio.getAttribute("aria-checked") === "true";
  }

  function composedParent(node) {
    return node.parentElement || node.getRootNode?.()?.host || null;
  }

  function composedContains(container, node) {
    for (let n = node; n; n = composedParent(n)) {
      if (n === container) return true;
    }
    return false;
  }

  const ariaRadioGroupIds = new WeakMap();
  let nextAriaRadioGroupId = 1;

  // Native radios grouped by `name` (as before), plus custom ARIA radios
  // grouped by their nearest role="radiogroup" (or, failing that, their
  // shared parent) — given a stable synthetic name so the existing
  // attempted/queued bookkeeping (keyed by name) works unchanged.
  function collectRadioGroups(root) {
    const groups = new Map();
    for (const radio of deepQueryAll(root, 'input[type="radio"]')) {
      if (!radio.name || radio.disabled) continue;
      if (!groups.has(radio.name)) groups.set(radio.name, []);
      groups.get(radio.name).push(radio);
    }
    for (const radio of deepQueryAll(root, '[role="radio"]')) {
      if (!isAriaRadio(radio) || radio.getAttribute("aria-disabled") === "true") continue;
      let groupEl = null;
      for (let n = composedParent(radio); n; n = composedParent(n)) {
        if (n.getAttribute?.("role") === "radiogroup") { groupEl = n; break; }
      }
      groupEl ||= composedParent(radio);
      if (!groupEl) continue;
      if (!ariaRadioGroupIds.has(groupEl)) ariaRadioGroupIds.set(groupEl, `aria-radio-group-${nextAriaRadioGroupId++}`);
      const name = ariaRadioGroupIds.get(groupEl);
      if (!groups.has(name)) groups.set(name, []);
      groups.get(name).push(radio);
    }
    return groups;
  }

  // Confirmed real (Workable's YES/NO buttons, tested live): a
  // <div role="radio"> around <label><input type="radio" aria-hidden></label>
  // — clicking the div selected nothing (aria-checked stayed "false"), while
  // clicking the label (or the input) inside it did. Radios only: a second
  // click is harmless on a radio but would untick a checkbox.
  function clickInnerRadioIfStillUnchecked(wrapper) {
    if (wrapper.getAttribute("role") !== "radio" || wrapper.getAttribute("aria-checked") === "true") return;
    const input = wrapper.querySelector('input[type="radio"]');
    if (!input) return;
    (input.closest("label") || input).click();
  }

  // Same native-setter-override discipline as setNativeValue, applied to
  // `checked` instead of `value` — frameworks track checkbox/radio state via
  // the same kind of intercepted property setter.
  function setNativeChecked(radio) {
    // Custom ARIA radio (see isAriaRadio): no native `checked` setter to
    // drive — a real click is what the component itself listens for
    // (confirmed on SmartRecruiters: aria-checked flips to "true").
    if (isAriaRadio(radio)) {
      if (radio.getAttribute("aria-checked") !== "true") radio.click();
      clickInnerRadioIfStillUnchecked(radio);
      return;
    }
    // A real input wrapped in its own ARIA checkbox/radio control (confirmed
    // real: Rippling's <div role="checkbox" aria-checked="false"> around a
    // hidden <input type="checkbox">) — the wrapper is what the page listens
    // to, so a direct checked-set on the hidden input never reaches it.
    const ariaWrapper = radio.parentElement?.closest('[role="checkbox"], [role="radio"]');
    if (ariaWrapper) {
      if (ariaWrapper.getAttribute("aria-checked") !== "true") ariaWrapper.click();
      clickInnerRadioIfStillUnchecked(ariaWrapper);
      return;
    }
    const proto = Object.getPrototypeOf(radio);
    const descriptor = Object.getOwnPropertyDescriptor(proto, "checked");

    radio.focus();
    radio.dispatchEvent(new Event("focus", { bubbles: true, composed: true }));
    descriptor.set.call(radio, true);
    radio.dispatchEvent(new Event("click", { bubbles: true, composed: true }));
    radio.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    radio.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
    radio.blur();
    radio.dispatchEvent(new Event("blur", { bubbles: true, composed: true }));
    radio.dispatchEvent(new Event("focusout", { bubbles: true, composed: true }));
  }

  // ---- Education & Work Experience (first entry only) ----
  // profile.education[]/experience[] already exist (parsed from the user's
  // resume) with real structured data — this is genuinely new deterministic
  // support, not a classify-fields concern, since these are per-entry array
  // fields with no single "known key" to fall back to.
  //
  // Scope for this pass: only the FIRST entry of each section. Repeated
  // entries (2nd job, 2nd degree) need "Add"-button automation whose
  // behavior varies too much across ATS platforms to safely generalize yet
  // — left as a flagged follow-up, not silently dropped.
  const EDUCATION_FIELD_MATCHERS = [
    { key: "institution", patterns: ["school", "university", "institution", "college"] },
    { key: "degree", patterns: ["degree"] },
    { key: "field", patterns: ["field of study", "major", "specialization", "discipline"] },
    // Education entries in our Candidate model have startDate/endDate,
    // same as experience (confirmed real: RTX/Phenom's Education section
    // has its own plain "From"/"To" fields, reported "not recognized" with
    // no matcher for either). Same patterns as EXPERIENCE_FIELD_MATCHERS.
    { key: "startDate", patterns: ["from", "start date", "started"] },
    { key: "endDate", patterns: ["to", "end date", "ended"] },
    // "lastyearattended" targets Workday's own field id directly (confirmed
    // via real HTML: id="...-lastYearAttended-dateSectionYear-input" — its
    // own accessible label is just the generic "Year", shared with the
    // "firstYearAttended" field, so label text alone can't tell them apart).
    { key: "graduationYear", patterns: ["graduation year", "year of passing", "completion year", "year of graduation", "completion date", "graduation date", "lastyearattended", "end date year"] },
    { key: "gpa", patterns: ["gpa", "cgpa", "overall result", "percentage", "grade"] },
  ];

  const EXPERIENCE_FIELD_MATCHERS = [
    { key: "title", patterns: ["job title", "position", "role title", "title"] },
    // excludePatterns: confirmed real (Seagate's SAP SuccessFactors) —
    // "Employer Country" / "Employer State" matched "employer" and searched
    // their country/state lists for "Microsoft".
    { key: "company", patterns: ["company", "employer", "organization"], excludePatterns: ["country", "state", "city", "province", "address", "phone", "type of business", "industry"] },
    { key: "location", patterns: ["location", "city"] },
    { key: "startDate", patterns: ["from", "start date", "started"] },
    { key: "endDate", patterns: ["to", "end date", "ended"] },
    { key: "description", patterns: ["description", "responsibilities", "summary", "duties"] },
    // Confirmed real (Johns Hopkins APL's iCIMS form): "Is this your
    // current job?" is a per-entry SELECT/dropdown, not a checkbox —
    // CURRENT_POSITION_PATTERNS below only ever handles the checkbox
    // shape, so this exact question was never even attempted for any
    // entry, current or not (QuikTrip's own "current: true" entry was
    // left on "— Make a Selection —" despite the data being right there).
    { key: "isCurrentJob", patterns: ["current job", "currently work here", "currently working here", "current position", "still work here", "still working here", "presently employed"] },
  ];

  // "currently working here" is the -ing wording ("I'm currently working
  // here") — the plain "currently work here" pattern never matches it.
  const CURRENT_POSITION_PATTERNS = [
    "currently work here",
    "currently working here",
    "currently working",
    "current position",
    "i currently work",
    "still work here",
    "still working here",
    "present",
  ];

  // Certifications and Websites both render zero entry fields until "Add"
  // is clicked (confirmed via real HTML, same shape as Work Experience) —
  // handled the same way via revealFirstEntryIfNeeded before filling.
  const CERTIFICATION_FIELD_MATCHERS = [
    // Order matters — classifyStructured returns the FIRST matcher whose
    // pattern matches, so the more specific keys below (issuer/date/url/
    // certificateId) need first refusal before the bare "certification"/
    // "certificate" patterns added to "name" below get a chance — otherwise
    // a label like "Certification Number" or "Certification Date" would
    // wrongly resolve to "name" instead of falling through to its real key.
    { key: "issuer", patterns: ["issuing organization", "issuer", "organization", "issued by"] },
    // Checked before the bare "date" key below — "Expiration Date"/"End
    // Date"/"Valid Until" all contain the substring "date" too (or don't,
    // in "valid until"'s case, but would otherwise fall through
    // unrecognized), so without this a certification's expiry field would
    // wrongly resolve to its issue date instead, or never resolve at all.
    { key: "expiryDate", patterns: ["expiration date", "expiry date", "end date", "valid until", "expires"] },
    { key: "date", patterns: ["issue date", "date issued", "date"] },
    { key: "url", patterns: ["credential url", "certificate url", "url", "link"] },
    // Confirmed real (Workday, 7-Eleven's job form): reordering this ahead
    // of "name" only helps when the label actually matches one of THESE
    // patterns — "Certification Number" matched none of them and still
    // fell through to bare "certification" in "name" below, filling the
    // certification's NAME into a field meant for a license/credential
    // number. "certification number" needed to be listed explicitly, not
    // just implied by being "more specific than a bare word."
    { key: "certificateId", patterns: ["credential id", "certificate id", "license number", "certification id", "certification number"] },
    // Confirmed real (Workday, 7-Eleven's job form): a bare "Certification"
    // label (no "name" suffix at all) matched none of the original
    // patterns — the field is still clearly the certification's own name
    // field, not needing the word "name" spelled out to mean that.
    // excludePatterns: a nested "Specialty"/"Specialties" field's id gets
    // scoped under its parent certification's own id (Workday's nesting
    // convention), so it also contains "certification" as a whole word
    // once normalized — genuinely unrelated to the certification's name.
    { key: "name", patterns: ["certification name", "certificate name", "credential name", "certification", "certificate", "name", "title"], excludePatterns: ["specialty", "specialties"] },
  ];

  // profile.websites (built by adaptCandidateProfile()) is a flat array of
  // URL strings, not objects — mapped to {url: ...} entries at the call site
  // so it fits the same entries-array shape fillRepeatedEntries expects.
  const WEBSITE_FIELD_MATCHERS = [{ key: "url", patterns: ["website", "url", "link"] }];

  // "language" alone would also match "Proficiency" fields on some sites
  // that phrase it as "Language Proficiency" — checked second so the more
  // specific "proficiency"/"fluency"/"level" patterns get first refusal,
  // same ordering reason CERTIFICATION_FIELD_MATCHERS' more specific keys
  // come before its bare "name" pattern above.
  const LANGUAGE_FIELD_MATCHERS = [
    { key: "proficiency", patterns: ["proficiency", "fluency", "level", "skill level"] },
    { key: "language", patterns: ["language", "language name"] },
  ];

  // Candidate.model.js stores proficiency as a fixed enum
  // (basic/conversational/fluent/native) — real ATS proficiency dropdowns
  // word this every possible way ("Native or Bilingual", "Full
  // Professional", "Elementary"...), so this maps to plain, commonly-used
  // English words instead and lets the existing option-matching heuristics
  // (comboboxTextsMatch, normalize+includes) find the closest real option,
  // rather than inventing a hardcoded synonym table for wording no
  // confirmed-real form has been seen using yet.
  function languageProficiencyText(proficiency) {
    switch (proficiency) {
      case "native":
        return "Native";
      case "fluent":
        return "Fluent";
      case "conversational":
        return "Conversational";
      case "basic":
        return "Basic";
      default:
        return null;
    }
  }

  const SECTION_PATTERNS = {
    education: ["education", "academic background", "qualifications"],
    experience: ["work experience", "employment", "professional experience", "experience"],
    certifications: ["certifications", "certification", "licenses", "credentials"],
    websites: ["websites", "website", "personal links"],
    languages: ["languages", "language"],
  };

  // Word-boundary match, not plain substring — needed for short/ambiguous
  // tokens like "to"/"from"/"gpa" that would otherwise false-match inside
  // unrelated words (e.g. "gpa" substring-matching inside "propaganda").
  function matchesWholeWord(haystack, pattern) {
    const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`\\b${escaped}\\b`).test(haystack);
  }

  function classifyStructured(field, matchers) {
    // Tiered, not blended into one flat haystack: a real name/id/aria-label/
    // resolved-label match always wins over placeholder, which is checked
    // only as a last resort. Confirmed real on Breezy: Work History's Start
    // and End date inputs both carry a leftover placeholder="Company" (a
    // copy-paste artifact), which used to falsely win against "company"
    // before either date field's own real label (a plain-text sibling span,
    // not a <label>) ever got a chance to match "startDate"/"endDate".
    const strongText = normalize(
      [field.name, field.id, field.getAttribute("aria-label"), labelForField(field)].join(" ")
    );
    // excludePatterns confirmed necessary (Workday's Certifications
    // section, 7-Eleven's job form): a nested "Specialty" field's id is
    // "certification-11--specialties-7--specialtyParent" — Workday scopes
    // every sub-entity's id under its parent entry's id namespace, and
    // normalize() turns those hyphens into spaces, so the id alone reads
    // as "...certification 11 specialties 7 specialtyparent...", matching
    // "certification" as a whole word even though the field is a
    // completely unrelated Specialty, not a certification name. Same
    // excludePatterns convention matchRadioQuestion already uses.
    //
    // Confirmed real, serious (Ashby/WRITER): startDate/endDate's bare
    // "from"/"to" patterns exist for genuinely short field labels (RTX/
    // Phenom's plain "From"/"To" — see EXPERIENCE_FIELD_MATCHERS' own
    // comment), but matchesWholeWord only checks the word appears somewhere
    // standalone, not that the label IS that word. WRITER's cultural-values
    // essay question — "Please give an example FROM your professional
    // experience..." — happened to sit inside the same detected Experience
    // section and matched bare "from", getting filled with a job's raw ISO
    // startDate instead of being left as the free-text question it actually
    // is. A genuine "From"/"To" field label is always short; a full
    // sentence containing that common word as connective tissue isn't one,
    // whatever the word happens to be.
    //
    // Confirmed real, serious AGAIN (KKR/Greenhouse): this function is no
    // longer only called for fields already confirmed to sit inside a
    // correctly-detected structured section (fillRepeatedEntries) — it's
    // also now used as a direct fallback classifier on ARBITRARY fields
    // across the whole page (see fillField's/scanAndFillGenericComboboxes'
    // own experience/education fallback checks), where there's no such
    // boundary confidence at all. "Are you legally authorized to work for
    // our company in the U.S.?" and a family-members question mentioning
    // "Global Atlantic Financial Company" both matched bare "company" and
    // got filled with the candidate's employer name. "degree" is the same
    // shape of risk ("to what degree...", "advanced degree" showing up in
    // unrelated prose) even without a caught instance yet — added
    // preemptively given how serious a wrong-data insert is here, not
    // speculatively for its own sake.
    const RISKY_SHORT_WORD_PATTERNS = ["from", "to", "company", "degree", "title"];
    // The visible label on its own counts too — confirmed real, serious
    // (Workday Work Experience): strongText includes the field's id, and
    // Workday's ids are long ("workExperience-3--companyName"), so a plain
    // "Company*" / "From*" label was judged a long sentence and refused —
    // Company and From stayed empty while "Job Title" (a multi-word,
    // non-risky pattern) still filled. Same fix as classify()'s City case.
    // The risky word must be IN that short label itself, so a short generic
    // aria-label ("Select One Required") on a long question ("...worked for
    // our company?") can never unlock a match found elsewhere in the text.
    const visibleLabel = normalize(labelForField(field) || field.getAttribute("aria-label") || "");
    const labelIsShort = visibleLabel.length > 0 && visibleLabel.length <= 20;
    const isShortLabel = strongText.length <= 20;
    const patternIsSafe = (p) =>
      isShortLabel || !RISKY_SHORT_WORD_PATTERNS.includes(p) || (labelIsShort && matchesWholeWord(visibleLabel, p));
    for (const matcher of matchers) {
      if (
        matcher.patterns.some((p) => patternIsSafe(p) && matchesWholeWord(strongText, p)) &&
        !(matcher.excludePatterns || []).some((p) => matchesWholeWord(strongText, p))
      ) {
        return matcher.key;
      }
    }
    const placeholderText = normalize(field.getAttribute("placeholder") || "");
    const placeholderIsShort = placeholderText.length <= 20;
    const placeholderPatternIsSafe = (p) => placeholderIsShort || !RISKY_SHORT_WORD_PATTERNS.includes(p);
    for (const matcher of matchers) {
      if (
        matcher.patterns.some((p) => placeholderPatternIsSafe(p) && matchesWholeWord(placeholderText, p)) &&
        !(matcher.excludePatterns || []).some((p) => matchesWholeWord(placeholderText, p))
      ) {
        return matcher.key;
      }
    }
    return null;
  }

  // Locates the section's container, preferring the ARIA group landmark
  // pattern (`role="group"` + `aria-labelledby`) confirmed on a real Workday
  // form, with a plain-heading fallback for sites that don't use it — this
  // is a general accessible-forms pattern, not Workday-specific.
  // A real Education/Experience/Certifications/Websites section container
  // never legitimately holds this many form fields — confirmed real bug:
  // on an Oracle Cloud "Application Questions" page (23 unrelated Yes/No
  // questions, nothing to do with education at all), some ancestor's
  // heading/aria-label text happened to contain a whole-word match for
  // "qualifications" (SPA apps often keep earlier steps' content, like the
  // original job posting's "Qualifications" blurb, mounted in the DOM even
  // after navigating past it), and the fallback returned a container
  // wrapping most of the entire page — 74 fields, all mismatched against
  // education data. Rejecting any candidate this large is a blunt but
  // effective backstop against that whole class of false-positive, on any
  // site, regardless of what text happens to cause it.
  const MAX_PLAUSIBLE_SECTION_FIELDS = 40;

  function isPlausibleSectionContainer(container, sectionKey, matchedVia, matchedText) {
    const fieldCount = deepQueryAll(container, "input, select, textarea").length;
    // Confirmed real (Recruitee): the absolute 40-field cap alone wasn't
    // enough — on a genuinely SMALL form (well under 40 fields total), the
    // whole form's own wrapper can slip through as a "plausible" match for
    // whatever section pattern happened to match a heading/aria-label
    // somewhere on the page, sweeping in completely unrelated fields (Full
    // Name, Email, CV upload, Cover letter) as if they were repeated
    // entries of that section — each then ALSO got correctly picked up and
    // filled by the normal generic field scan, so the sidebar showed every
    // one of them twice: once as "Not recognized as a known field" from
    // this wrongly-matched section, once as the real filled result. No
    // genuine sub-section should ever contain MOST of the page's own
    // fields — only an accidentally-matched whole-form container would.
    // Comparing against the page's own total field count catches this
    // regardless of how large or small the form is, not just large ones.
    const totalPageFields = deepQueryAll(document, "input, select, textarea").length;
    const tooLargeAbsolute = fieldCount > MAX_PLAUSIBLE_SECTION_FIELDS;
    const tooLargeRelative = totalPageFields > 0 && fieldCount > totalPageFields * 0.6;
    if (tooLargeAbsolute || tooLargeRelative) {
      console.log(
        `[DsAutoapply] findSectionContainer("${sectionKey}"): rejected a match via ${matchedVia} ("${matchedText}") — ${fieldCount}/${totalPageFields} fields is implausibly large for a single section, likely matched unrelated page content`
      );
      return false;
    }
    console.log(`[DsAutoapply] findSectionContainer("${sectionKey}"): matched via ${matchedVia} ("${matchedText}"), ${fieldCount} field(s)`);
    return true;
  }

  // Presents a fixed set of real, still-attached DOM elements as one
  // combined querySelector(All) scope, without moving any of them out of
  // the page (which would break Angular/React bindings on live nodes).
  // querySelectorAll delegates to each element in turn and concatenates —
  // sufficient for every call site in this file, none of which need a
  // single unified root.
  function makeSiblingSetContainer(elements) {
    return {
      querySelectorAll(selector) {
        const results = [];
        for (const el of elements) {
          if (el.matches(selector)) results.push(el);
          results.push(...el.querySelectorAll(selector));
        }
        return results;
      },
      querySelector(selector) {
        for (const el of elements) {
          if (el.matches(selector)) return el;
          const found = el.querySelector(selector);
          if (found) return found;
        }
        return null;
      },
      contains(node) {
        return elements.some((el) => el === node || el.contains(node));
      },
    };
  }

  // True only for a heading recognized as one of THIS file's own tracked
  // section boundaries (education/experience/certifications/websites) —
  // the same dictionary already used to locate the section in the first
  // place, not a new site-specific list. A sub-heading that isn't one of
  // these (e.g. "Work History" nested under "Experience") is real content
  // belonging to its enclosing section, not a boundary of its own.
  function isKnownSectionHeadingText(text) {
    return Object.values(SECTION_PATTERNS).some((patterns) => patterns.some((p) => matchesWholeWord(text, p)));
  }

  // Finds a heading's real section content when there's no wrapping
  // fieldset/section to rely on. Confirmed real on Breezy: "Education" is
  // just <div class="section-header"><h3>Education</h3></div> — a thin
  // wrapper around the heading alone — with the actual entry list and "Add
  // Education" link living as FLAT SIBLINGS of that wrapper, not
  // descendants, and with "Work History" and "Experience Summary" as
  // further flat siblings on either side (same shared parent, no dedicated
  // wrapper per section at all). Walking up to that shared parent would
  // sweep in all three sections at once — confirmed real: Education's
  // "structured section" scan picked up Work History's Company/Title/
  // Summary/date fields this way. Instead, walk forward through siblings
  // starting at the heading's own wrapper, stopping at the next sibling
  // that contains one of this file's OWN recognized section headings —
  // stopping at literally any heading is too broad, since "Work History"
  // is itself an h3 sub-heading that belongs inside "Experience", not a
  // boundary (confirmed real: naive any-heading stop cut Experience off
  // right after its own <h2>, before ever reaching Work History's fields).
  function findFlatSectionContent(heading) {
    const headerWrapper = heading.parentElement;
    if (!headerWrapper) return null;
    if (
      headerWrapper.querySelector("input, select, textarea") ||
      Array.from(headerWrapper.querySelectorAll("button, a, [role='button']")).some((el) =>
        /\badd\b/i.test((el.textContent || "").trim())
      )
    ) {
      return headerWrapper;
    }

    const headingSelector = "h1, h2, h3, h4, h5, h6, legend";
    const siblings = [headerWrapper];
    let node = headerWrapper.nextElementSibling;
    while (node) {
      const nextHeading = node.matches(headingSelector) ? node : node.querySelector(headingSelector);
      if (nextHeading && isKnownSectionHeadingText(normalize(nextHeading.textContent || ""))) break;
      siblings.push(node);
      node = node.nextElementSibling;
    }
    return siblings.length > 1 ? makeSiblingSetContainer(siblings) : headerWrapper;
  }

  function findSectionContainer(sectionKey) {
    const patterns = SECTION_PATTERNS[sectionKey];

    const groups = deepQueryAll(null, "[role='group']");
    for (const group of groups) {
      const labelledBy = group.getAttribute("aria-labelledby");
      const labelEl = labelledBy ? document.getElementById(labelledBy) : null;
      const combined = normalize(`${labelEl?.textContent || labelledBy || ""} ${group.getAttribute("aria-label") || ""}`);
      if (patterns.some((p) => matchesWholeWord(combined, p)) && isPlausibleSectionContainer(group, sectionKey, "role=group", combined)) {
        return group;
      }
    }

    // Confirmed real (Workable, actual HTML): each repeated section is
    // <div data-ui="education"> holding a <p id="education_label"> label and
    // its own "+ Add" button — no heading tag and no role="group", so neither
    // pass here found it and Education/Experience were never filled. Exact
    // match on the attribute value only (never "contains"), so a field like
    // data-ui="summary" or an unrelated widget can't be mistaken for one.
    // Checked before the looser heading pass below, which otherwise matched
    // an unrelated "Visit website" heading on the same page.
    const tagged = deepQueryAll(null, "[data-ui]");
    for (const el of tagged) {
      const value = normalize(el.getAttribute("data-ui") || "");
      if (patterns.includes(value) && isPlausibleSectionContainer(el, sectionKey, "data-ui", value)) {
        return el;
      }
    }

    const headings = deepQueryAll(null, "h1, h2, h3, h4, h5, h6, legend");
    for (const heading of headings) {
      const text = normalize(heading.textContent || "");
      if (!patterns.some((p) => matchesWholeWord(text, p))) continue;
      // Confirmed real (Ashby's job-posting sidebar): an "Employment Type"
      // heading ("Full time") matched the experience pattern "employment"
      // and was scanned as a Work Experience section — 0 fields, a hunt for
      // an "Add" button that doesn't exist, and repeated work on every pass.
      if (/\bemployment (type|status)\b/.test(text)) continue;
      const candidate = heading.closest("fieldset, section") || findFlatSectionContent(heading);
      if (candidate && isPlausibleSectionContainer(candidate, sectionKey, "heading", text)) {
        return candidate;
      }
    }
    return null;
  }

  // Whether a field structurally belongs to the Education or Experience
  // section, independent of whether classifyStructured recognizes its
  // specific purpose — a field can sit inside one of these sections
  // without EDUCATION_FIELD_MATCHERS/EXPERIENCE_FIELD_MATCHERS having a key
  // for it at all (e.g. an education entry's own "Start Date"), and still
  // needs to be treated as belonging to that context rather than as a
  // generic, top-level question.
  function isInsideEducationOrExperienceSection(field) {
    return [findSectionContainer("education"), findSectionContainer("experience")].some((container) =>
      container?.contains?.(field)
    );
  }

  // Broader than isInsideEducationOrExperienceSection above — every
  // repeated-entry section a candidate can have multiple of, used to keep
  // the primary resume-upload slot from being confused with a per-entry
  // file input scoped to just one entry (see fillField's file-type branch).
  function isInsideRepeatedEntrySection(field) {
    return ["education", "experience", "certifications", "websites", "languages"].some((key) => findSectionContainer(key)?.contains?.(field));
  }

  // Best <option> for a stored education/experience value. Confirmed real,
  // serious (NYU Langone's SilkRoad): "Master of Science" picked the first
  // option CONTAINING it — "Master of Science, Nursing" — out of a dozen
  // specialties, and a school name fell through to loose word overlap and
  // picked "Tacoma Community College" (shared word: "college").
  // Exact > containment either way (a stored "Trinity College Dublin"
  // finds a "Trinity College" option) > for degrees, the specialty matching
  // the field of study (prefix-tolerant: these lists truncate, "...in
  // Informati") > the most generic option ("Master Of Science - M S") —
  // never another field's specialty. Schools never use word overlap.
  function bestStructuredSelectOption(options, value, key, fieldOfStudy) {
    const text = (o) => normalize(o.textContent);
    const target = normalize(value);
    const real = options.filter((o) => text(o) && !PLACEHOLDER_OPTION_TEXT.test(text(o)));
    const exact = real.find((o) => text(o) === target);
    if (exact) return exact;

    const longerThanTarget = real.filter((o) => text(o).includes(target));
    if (longerThanTarget.length) {
      if (longerThanTarget.length === 1) return longerThanTarget[0];
      const targetWords = new Set(target.split(" "));
      const hintWords = normalize(fieldOfStudy || "")
        .split(" ")
        .filter((w) => w.length >= 4 && !targetWords.has(w));
      const extraWords = (o) => text(o).split(" ").filter((w) => !targetWords.has(w));
      // Whole-word hits count double over truncated-prefix hits ("Electrical"
      // beats "...in Engineeri" for "Electrical Engineering").
      const hintScore = (o) =>
        extraWords(o).reduce(
          (sum, w) => sum + (hintWords.includes(w) ? 2 : hintWords.some((h) => (w.length >= 5 && h.startsWith(w)) || (h.length >= 5 && w.startsWith(h))) ? 1 : 0),
          0,
        );
      const hinted = hintWords.length ? [...longerThanTarget].sort((a, b) => hintScore(b) - hintScore(a))[0] : null;
      if (hinted && hintScore(hinted) > 0) return hinted;
      // Generic: extra words are only degree abbreviations ("m s", "ms",
      // "msc", "degree") — then the fewest extra words.
      const GENERIC = new Set(["m", "s", "ms", "msc", "ma", "mba", "b", "bs", "bsc", "ba", "degree", "general", "of", "in"]);
      const generic = longerThanTarget.find((o) => extraWords(o).every((w) => GENERIC.has(w)));
      if (generic) return generic;
      if (key === "degree") return null; // only specialties left — don't pick someone else's
      return [...longerThanTarget].sort((a, b) => extraWords(a).length - extraWords(b).length)[0];
    }

    const shorterThanTarget = real.filter((o) => text(o).length >= 4 && containsWholeWords(target, text(o)));
    if (shorterThanTarget.length) return [...shorterThanTarget].sort((a, b) => text(b).length - text(a).length)[0];

    if (key === "institution") return null;
    return (
      (key === "degree" ? preferredTechnicalDegreeOption(real, value, (o) => o.textContent) : null) ||
      real.find((o) => degreeSynonymsMatch(o.textContent, value)) ||
      real.find((o) => comboboxTextsMatch(o.textContent, target)) ||
      null
    );
  }

  async function fillStructuredField(field, value, fieldLabel, key, fieldOfStudy) {
    const stringValue = String(value);
    // Confirmed real (Johns Hopkins APL's iCIMS form): a Start/End date's
    // own Month/Day/Year sub-controls each inherit the shared "Start
    // date"/"End date" label text via their own aria-labelledby chain
    // (which references the SAME outer label alongside their own), so all
    // three independently classify as startDate/endDate too — the raw ISO
    // value was being searched for whole in a Month/Day <select>'s Jan-Dec
    // options (never matching) and typed verbatim into the Year <input>
    // ("2022-07-01T00:00:00.000Z" is never a valid year), failing every
    // time regardless of which of the three actually got reached. This
    // widget's own naming convention suffixes each sub-control's id/name
    // with "_Month"/"_Date"/"_Year", which is what lets each be filled
    // with just its own portion of the parsed date instead of the whole
    // value.
    if (key === "startDate" || key === "endDate") {
      const idOrName = field.id || field.name || "";
      const isDateSubControl = /_(Month|Date|Year)$/.test(idOrName);
      if (isDateSubControl) {
        const parsed = new Date(stringValue);
        if (Number.isNaN(parsed.getTime())) return false;
        if (/_Month$/.test(idOrName) && field.tagName === "SELECT") {
          const monthValue = String(parsed.getMonth() + 1).padStart(2, "0");
          const option = Array.from(field.options).find((o) => o.value === monthValue);
          if (!option) return false;
          field.value = monthValue;
          field.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
          return true;
        }
        if (/_Date$/.test(idOrName) && field.tagName === "SELECT") {
          const dayValue = String(parsed.getDate());
          const option = Array.from(field.options).find((o) => o.value === dayValue);
          if (!option) return false;
          field.value = dayValue;
          field.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
          return true;
        }
        if (/_Year$/.test(idOrName)) {
          return setNativeValue(field, String(parsed.getFullYear()));
        }
        return false;
      }
    }
    if (isIcimsCustomDropdown(field)) {
      return fillIcimsCustomDropdown(field, stringValue, fieldLabel, { fallbackToOther: key === "institution" });
    }
    if (field.tagName === "SELECT") {
      // Confirmed real (RTX/Phenom's Degree dropdown): a plain substring
      // check only ever matches when the option's own text is short enough
      // to be contained in the profile's value ("Please Select" vs "yes"-
      // style long-option/short-answer fields) — it fails the opposite,
      // very common shape where the option NAMES A CATEGORY ("Bachelors")
      // and the profile has the specific phrase ("Bachelor of Technology").
      // degreeSynonymsMatch/comboboxTextsMatch already solve exactly this
      // for custom-combobox degree fields elsewhere in this file; a plain
      // native <select> deserves the same fallback instead of only ever
      // working when the value happens to already be the option's exact
      // wording.
      const option = bestStructuredSelectOption(Array.from(field.options), stringValue, key, fieldOfStudy);
      if (!option) return false;
      field.value = option.value;
      field.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
      return true;
    }
    if (field.type === "date") {
      const finalValue = formatDateForField(field, stringValue);
      if (!finalValue) return false;
      // Confirmed real: this branch already KNOWS field.type is "date" —
      // typeCharacterByCharacter is for masked/segmented TEXT fields, whose
      // JS mask handler needs each keystroke; a native date input has its
      // own segment-by-segment interaction and silently stayed empty when
      // typed into this way instead. setNativeValue (inside fillDateField)
      // sets it directly, correctly, like any other native form control.
      return fillDateField(field, finalValue);
    }
    if (isReactDatePickerField(field)) {
      const parsedDate = new Date(stringValue);
      if (!Number.isNaN(parsedDate.getTime()) && (await fillMonthPickerDate(field, parsedDate))) {
        return true;
      }
      const finalValue = formatDateForField(field, stringValue);
      if (!finalValue) return false;
      return fillDateField(field, finalValue);
    }
    // A plain text box masked as MM/DD/YYYY (Paylocity's Work History
    // From/To) — none of the date-specific branches above match it, so the
    // raw ISO value ("2024-09-01T00:00:00.000Z") fell through to the bottom
    // of this function and got written in verbatim. Format it the way the
    // field's own placeholder asks, like every other date-shaped field.
    if ((key === "startDate" || key === "endDate") && isDateShapedField(field)) {
      const finalValue = formatDateForField(field, stringValue);
      if (!finalValue) return false;
      return fillDateField(field, finalValue);
    }
    if (isMultiselectSearchBox(field)) {
      return fillMultiselectSearch(field, [stringValue], fieldLabel, { fallbackToOther: key === "institution", retryWithKeyWord: key === "field" });
    }
    // role="spinbutton" year/date fields (confirmed via real HTML: a
    // separate decorative "YYYY" display div sits alongside the real
    // input) are the same segmented-input shape that caused the "10/10/0010"
    // masked-date bug — bulk-setting the value bypasses their internal
    // per-keystroke state the same way, so type it out instead.
    // Confirmed real (Workday Work Experience "From*"/"To*" MM/YYYY boxes):
    // each date is separate Month/Year spinbuttons that both carry the
    // From/To label, so each got the raw "2022-01-01T00:00:00.000Z" typed
    // into it and stayed empty ("The field From is required"). A date key
    // on a Month/Day/Year segment now gets just its own part. UTC parts —
    // the stored value is midnight UTC, which local time would turn into
    // the previous month/year in the US.
    if ((key === "startDate" || key === "endDate") && field.getAttribute("role") === "spinbutton") {
      const parsed = new Date(stringValue);
      const segment = /\bmonth\b|datesectionmonth/.test(normalize(`${field.getAttribute("aria-label") || ""} ${field.id || ""}`))
        ? "month"
        : /\bday\b|datesectionday/.test(normalize(`${field.getAttribute("aria-label") || ""} ${field.id || ""}`))
          ? "day"
          : /\byear\b|datesectionyear/.test(normalize(`${field.getAttribute("aria-label") || ""} ${field.id || ""}`))
            ? "year"
            : null;
      if (segment && !Number.isNaN(parsed.getTime())) {
        const part =
          segment === "month"
            ? String(parsed.getUTCMonth() + 1).padStart(2, "0")
            : segment === "day"
              ? String(parsed.getUTCDate()).padStart(2, "0")
              : String(parsed.getUTCFullYear());
        // Focused, then a pause before typing — see typeSegmentedDate.
        return typeSegmentedDate([[field, part]]);
      }
    }
    if (field.getAttribute("role") === "spinbutton") {
      typeCharacterByCharacter(field, stringValue);
      return true;
    }
    // A custom combobox trigger (role="combobox"/aria-haspopup="listbox" on
    // an <input>, not caught by the Workday-specific isMultiselectSearchBox
    // check above) needs an actual option clicked through fillCustomCombobox
    // — not a raw value set. Confirmed real (SAP SuccessFactors): setting
    // .value directly made the field LOOK filled for a moment, but the
    // widget's own validation reverted it to "No Selection" since nothing
    // was genuinely selected through its expected interaction, while this
    // function still returned true and the sidebar wrongly reported
    // "filled." fillCustomCombobox actually opens the list and looks for a
    // matching option, so a genuine non-match now correctly comes back
    // false instead of a false-positive success.
    if (isComboboxField(field)) {
      // Confirmed real (Johns Hopkins APL's iCIMS form): a raw,
      // unformatted date value ("2022-07-01T00:00:00.000Z") was typed as
      // SEARCH TEXT into some combobox-shaped element that also happened
      // to classify as startDate/endDate — a date's real Month/Day/Year
      // sub-controls are already handled by the branches above (native
      // select, type="date", react-datepicker, spinbutton); nothing a
      // dropdown's options actually contain is ever going to match a raw
      // timestamp verbatim, so this path should never even be attempted
      // for a date key regardless of which specific element triggers it.
      if (key === "startDate" || key === "endDate") return false;
      return await fillCustomCombobox(field, stringValue, fieldLabel);
    }
    // Confirmed real bug: this discarded setNativeValue's return value and
    // always reported success, so a framework that silently rejects the
    // bulk native setter (confirmed: RTX's Phenom-based From/To fields)
    // never got the self-heal typeCharacterByCharacter retry that's already
    // built into setNativeValue for exactly this case — the sidebar showed
    // "filled" with the right value while the visible field stayed empty.
    return setNativeValue(field, stringValue);
  }

  // Confirmed real (Greenhouse's phone/country combobox): "No country
  // selected" doesn't match any of the original patterns, so it was
  // treated as a genuine already-filled answer and silently skipped —
  // every unfilled-state phrasing a widget might use needs to be
  // recognized, not just the "Select..."-style ones seen so far.
  // "No matches"/"No results": confirmed real (Mattel/SmartRecruiters) — a
  // search that filters everything out renders that as a role="option" row,
  // and it got clicked as the SQL question's "answer".
  const PLACEHOLDER_OPTION_TEXT = /^(select( one)?|choose( one)?|please select|no .+ selected|none selected|not selected|no answer|no (matches|results|options)( found)?|nothing found)$/;

  function isVisible(el) {
    if (typeof el.checkVisibility === "function") return el.checkVisibility();
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  // A real, pickable dropdown option — not an already-selected chip.
  // Confirmed via real HTML: Workday's multiselect keeps role="option" on a
  // selected chip permanently (data-automation-id="selectedItem"), distinct
  // from an actual dropdown option (data-automation-id="menuItem"). This is
  // a second, permanent guard alongside the before/after existingOptions
  // snapshot used elsewhere — belt and suspenders against the same class of
  // stale-chip contamination bug.
  function isRealOptionCandidate(el) {
    return isVisible(el) && el.getAttribute("data-automation-id") !== "selectedItem";
  }

  // Crude singularizer (strips a trailing "s") — good enough for the plural
  // mismatch this exists to fix, not a real stemmer.
  function singularize(word) {
    return word.replace(/s$/, "");
  }

  // Degree-LEVEL synonym groups — "B.Tech", "Bachelor of Technology", "BE",
  // and "Bachelors" are all the same level of degree, just named
  // differently across resumes/sites. Checked before the AI fallback so the
  // common case doesn't depend on a network round-trip at all; if one name
  // in a group isn't present as an option, another one in the same group
  // might be, so this checks the whole group, not just the literal target
  // text.
  const DEGREE_LEVEL_SYNONYMS = [
    { synonyms: ["bachelor", "bachelors", "btech", "b tech", "be", "bsc", "ba", "bcom", "bca", "bachelor of technology", "bachelor of engineering", "bachelor of science", "bachelor of arts", "bachelor of commerce", "undergraduate", "graduate"] },
    { synonyms: ["master", "masters", "mtech", "m tech", "me", "msc", "ma", "mcom", "mca", "mba", "master of technology", "master of engineering", "master of science", "master of arts", "master of commerce", "master of business administration", "postgraduate"] },
    { synonyms: ["phd", "doctorate", "doctoral"] },
    { synonyms: ["high school", "secondary", "12th", "xii", "intermediate", "hsc", "senior secondary"] },
    { synonyms: ["associate", "associates", "diploma", "polytechnic"] },
  ];

  // Dotted abbreviations lose their meaning in normalize(): "B.Sc." becomes
  // "b sc" (two words), which never equals the one-word synonym "bsc" — so
  // Workday needed an AI round-trip to map B.Sc. -> Bachelor of Science, and
  // a native <select> (Paylocity's "Degree Obtained": Bachelor/Master/...)
  // has no AI fallback at all. Matched here by the whole text collapsed to
  // one word, exact equality only, so it can't fire on ordinary sentences.
  const DEGREE_ABBREVIATIONS = [
    ["bs", "bsc", "ba", "be", "btech", "bcom", "bca", "beng"],
    ["ms", "msc", "ma", "me", "mtech", "mcom", "mca", "mba", "meng"],
    ["phd", "dphil"],
  ];

  function findDegreeSynonymGroup(text) {
    const normalized = normalize(text);
    const bySynonym = DEGREE_LEVEL_SYNONYMS.find((group) => group.synonyms.some((s) => matchesWholeWord(normalized, s)));
    if (bySynonym) return bySynonym;
    const collapsed = normalized.replace(/ /g, "");
    const abbreviationIndex = DEGREE_ABBREVIATIONS.findIndex((list) => list.includes(collapsed));
    // The first three synonym groups (bachelor, master, doctoral) line up
    // with DEGREE_ABBREVIATIONS by position; doctoral is group index 2.
    return abbreviationIndex === -1 ? undefined : DEGREE_LEVEL_SYNONYMS[abbreviationIndex];
  }

  // Confirmed real (Workday, Vishala's "Bachelor of Technology"): the list
  // had no B.Tech, and degreeSynonymsMatch accepts EVERY bachelor-level
  // option, so the first one — "B.A." (arts) — won. A technical degree
  // (technology/engineering/science, or its abbreviation) first looks for a
  // same-level science/engineering/technology option; arts/commerce are
  // never preferred. Returns null when there's no such option, so the old
  // "any same-level option" pick still runs after it.
  const TECHNICAL_DEGREE_WORDS = /\b(technology|engineering|science|sciences|btech|b tech|be|beng|bs|bsc|b s|b sc|b e|mtech|m tech|me|meng|ms|msc|m s|m sc|m e)\b/;
  const TECHNICAL_DEGREE_OPTION = /\b(science|sciences|engineering|technology|bs|bsc|b s|b sc|be|beng|b e|btech|b tech|ms|msc|m s|m sc|me|meng|m e|mtech|m tech)\b/;
  function preferredTechnicalDegreeOption(options, targetText, textOf = (o) => o) {
    const target = normalize(targetText);
    const group = findDegreeSynonymGroup(targetText);
    if (!group || group === DEGREE_LEVEL_SYNONYMS[2] || !TECHNICAL_DEGREE_WORDS.test(target)) return null;
    const sameLevel = options.filter((o) => findDegreeSynonymGroup(textOf(o)) === group);
    const technical = sameLevel.filter((o) => {
      const t = normalize(textOf(o));
      return TECHNICAL_DEGREE_OPTION.test(t) && !/\b(arts|commerce|fine arts)\b/.test(t);
    });
    // Engineering/technology first when the stored degree says so, else science.
    const wantsEngineering = /\b(technology|engineering|btech|b tech|be|beng|b e|mtech|m tech|me|meng|m e)\b/.test(target);
    return (
      (wantsEngineering && technical.find((o) => /\b(engineering|technology|be|beng|b e|btech|b tech|me|meng|m e|mtech|m tech)\b/.test(normalize(textOf(o))))) ||
      technical.find((o) => /\b(science|sciences|bs|bsc|b s|b sc|ms|msc|m s|m sc)\b/.test(normalize(textOf(o)))) ||
      technical[0] ||
      null
    );
  }

  function degreeSynonymsMatch(optionText, targetText) {
    const optionGroup = findDegreeSynonymGroup(optionText);
    const targetGroup = findDegreeSynonymGroup(targetText);
    return !!optionGroup && optionGroup === targetGroup;
  }

  // Confirmed real, serious (KKR/Greenhouse's Degree field): this combobox
  // fetches its options from a remote, term-filtered search endpoint (GET
  // .../education/degrees?term=...), not a static local list — typing the
  // literal STORED value as the search term only works when that exact
  // text happens to substring-match a real option server-side. "M.S."
  // returns zero options (confirmed live: the real options are spelled
  // out — "Masters", "Master of Business Administration (MBA)" — none
  // contain the literal substring "m.s."), so degreeSynonymsMatch above
  // never even gets real candidates to check, no matter how good its own
  // matching logic is. Typing this group's own short, common synonym
  // instead ("master") reliably returns real results, since every
  // spelled-out option in the same family contains it as a substring —
  // the match target itself stays the real stored value ("M.S."), only
  // what gets TYPED changes.
  function degreeSearchTerm(storedText) {
    return findDegreeSynonymGroup(storedText)?.synonyms[0] || storedText;
  }

  // Confirmed real (KKR/Greenhouse): "Information Technology & Management"
  // — a literal, common stored field-of-study value — has no matching
  // option anywhere in this site's own 252-entry Discipline list; the
  // closest real entries are "Information Systems" and "Information
  // Systems Management". Same remote-search problem as Degree above:
  // typing the stored value verbatim returns zero options (confirmed
  // live), but its shared word "information" reliably returns both real
  // candidates for the existing word-overlap matching (comboboxTextsMatch)
  // to choose between. Scoped to just this one confirmed-real gap rather
  // than a speculative full taxonomy of every possible field of study.
  const FIELD_OF_STUDY_SYNONYM_GROUPS = [
    {
      synonyms: ["information technology", "information systems", "computer information systems", "management information systems", "mis", "it"],
      searchTerm: "information",
    },
  ];

  function fieldOfStudySearchTerm(storedText) {
    const normalized = normalize(storedText);
    const group = FIELD_OF_STUDY_SYNONYM_GROUPS.find((g) => g.synonyms.some((s) => matchesWholeWord(normalized, s)));
    return group?.searchTerm || storedText;
  }

  // Word-level, plural-insensitive overlap check — for combobox options
  // that name a CATEGORY/LEVEL ("Bachelors") rather than the specific value
  // stored in the profile ("Bachelor of Technology"). Plain substring
  // matching fails there (the profile's phrase never contains "Bachelors"
  // verbatim), so this instead checks whether any meaningfully long word
  // from the option also appears in the target, ignoring the trailing "s".
  // Restricted to SHORT option text (<=3 words) — confirmed a real bug
  // without this: a long option like "Keshav Memorial Institute of
  // Technology" shares the single word "Technology" with a target like
  // "Bachelor of Technology" and would otherwise false-match. Real
  // category-style options (Bachelors, High School, Doctorate) are always
  // short, so this loses nothing by excluding long ones.
  // Confirmed real (Johns Hopkins APL's iCIMS form): "college"/"university"
  // etc. are near-universal filler words in institution names — checking
  // them for overlap turned this into "any option containing the word
  // 'College' matches any target institution whose own name also contains
  // 'College'", regardless of which actual college either one is. The
  // candidate's real school ("Vaagdevi College Of Engineering") wasn't in
  // this site's list at all, but "Agnes Scott College" got selected
  // anyway — sharing nothing with the real target except the word
  // "College" — instead of correctly falling through to "Other, Not
  // Listed". These words were never the discriminating part of a genuine
  // degree-category match either (e.g. "Bachelors" vs "Bachelor of
  // Technology" already overlaps on "bachelor" alone), so excluding them
  // costs nothing there while fixing the institution false-positive.
  const COMBOBOX_MATCH_STOPWORDS = new Set(["college", "university", "institute", "school", "academy", "polytechnic"]);

  function comboboxTextsMatch(optionText, targetNormalized) {
    const optionWords = normalize(optionText).split(" ").map(singularize).filter(Boolean);
    if (optionWords.length > 3) return false;
    const targetWords = targetNormalized.split(" ").map(singularize).filter(Boolean);
    return optionWords.some((w) => w.length > 3 && !COMBOBOX_MATCH_STOPWORDS.has(w) && targetWords.includes(w));
  }

  // Confirmed real (Wellfound's Apply modal): this dispatched Escape to
  // BOTH the button and `document` whenever a combobox search found no
  // match (e.g. "Set Your Location" searching for a bare test value like
  // "abc") — exactly the same class of bug closeAnyOpenPopup above already
  // documents fixing (Greenhouse's Radix UI Dialog closing on a bubbling
  // Escape), just never applied here too. Wellfound's own "Apply" modal
  // has its own Escape-to-close listener, which this bubbling keydown
  // reached just as well, silently kicking the candidate back to the job
  // search results with everything filled so far lost. Same reasoning,
  // same fix: a deliberate no-op. A combobox left open after a failed
  // search is a minor, later-cleaned-up annoyance; closing the candidate's
  // in-progress application out from under them is not an acceptable
  // trade for tidying that up.
  function closeComboboxPopup() {}

  // Confirmed real via actual HTML (Remote's Greenhouse-hosted application
  // form): react-select's <input role="combobox"> opens its menu on
  // mousedown, not on a plain click — element.click() only ever synthesizes
  // a "click" event, never the mousedown/mouseup pair a real pointer
  // interaction produces, so react-select's onMouseDown-based open handler
  // never fired and every option-read against these fields found nothing,
  // even though clicking it by hand worked fine. Firing the full
  // mousedown -> mouseup -> click sequence (what a real click naturally
  // produces) is what actually opens/toggles-closed this class of widget;
  // it's also a strict superset of a bare click for widgets that only
  // needed click() (Workday's native <button>, Darwinbox's div[role=combobox]),
  // so this replaces every plain button.click() used to open/close a
  // combobox rather than being a special case for react-select only.
  // Attempted fix, REVERTED (KKR/Greenhouse's School/Degree/Discipline and
  // "authorized to work" fields still show zero rendered options no matter
  // what element gets clicked — neither targeting the "__control" ancestor
  // nor a "Toggle flyout" button inside it opened the menu, and the second
  // attempt actively broke Country/visa-sponsorship/workedHereBefore, which
  // had been working reliably by clicking the input directly every prior
  // run. Back to that plain, proven behavior — the real cause of the
  // zero-options fields is still unknown and needs different evidence (the
  // actual rendered option list's HTML once genuinely open) before trying
  // another click target.
  function clickComboboxTrigger(button) {
    button.focus();
    const opts = { bubbles: true, cancelable: true, view: window };
    button.dispatchEvent(new MouseEvent("mousedown", opts));
    button.dispatchEvent(new MouseEvent("mouseup", opts));
    button.click();
  }

  // Force-closes any currently-open dropdown/listbox popup, no specific
  // button in mind. Confirmed necessary: the Degree combobox has no
  // aria-controls attribute, so it searches for options globally rather
  // than scoped to its own popup — if a PREVIOUS field's search failed and
  // left its own dropdown open (fillMultiselectSearch used to only clear
  // the search box on failure, never actually close the popup), that
  // leftover dropdown's options were still visible when Degree's global
  // search ran right after, and could get picked up as a false match.
  // Called before opening any new popup and after any failed match.
  //
  // Confirmed real, serious bug (Greenhouse's MyGreenhouse candidate
  // portal): this used to also simulate a page-wide "click outside"
  // (mousedown/mouseup/click on document.body) to dismiss floating-UI
  // dropdowns that don't respond to Escape alone. That's indistinguishable
  // from a genuine outside-click to a modal's own dismiss-on-outside-click
  // listener — the "Apply for this job" modal itself closed every time
  // this ran, wiping out the in-progress application. There's no way to
  // aim a simulated body click at "just this dropdown" without risking
  // exactly that collision, so it's gone entirely — Escape (dispatched to
  // whatever's currently focused, which is the correctly-scoped signal for
  // "close the thing I'm interacting with") plus an explicit blur is what's
  // left. This may leave the occasional stray multiselect dropdown open
  // longer than before; that's a strictly better trade than silently
  // closing the candidate's application.
  function closeAnyOpenPopup() {
    // Confirmed real (same Greenhouse portal, after removing the body-click
    // AND the .blur() that were here before): even a bare Escape keydown,
    // dispatched only to whatever's currently focused, still closed the
    // "Apply for this job" modal — Greenhouse's confirmed use of Radix UI
    // Dialog (see the "DialogContent requires a DialogTitle" warning seen
    // in the console) means the dialog itself likely has its own
    // Escape-to-close listener, which a bubbling Escape from a focused
    // descendant reaches just as well as one dispatched to the dialog
    // directly. There is no way to scope Escape so it can only reach "the
    // dropdown I actually want closed" and not also an ancestor modal —
    // every signal tried (click-outside, blur, Escape) turned out to be
    // exactly the signal some host page's own dismiss/leave-guard listens
    // for. This is now a deliberate no-op: a leftover open dropdown
    // occasionally contaminating a later field's search is a real but
    // minor annoyance; silently closing the candidate's in-progress
    // application is not an acceptable trade for avoiding it.
  }

  // Some role="option" rows (confirmed via real HTML: Workday's checkbox-
  // style multiselect list, used for Skills) aren't themselves the real
  // toggle target — they wrap a genuine <input type="checkbox"> (or,
  // plausibly, type="radio" for a conceptually single-select field like
  // School/Field of Study rendered through this same shared widget)
  // several levels deep, and that's what actually needs to be clicked.
  // Clicking the outer row worked for the single-select listbox case
  // (Degree, School's "Other" option) but silently did nothing for Skills,
  // which is why it looked like it "found" the right option (highlighted)
  // without ever actually checking it.
  // Confirmed real (Wellfound's "Years of experience" — an older
  // react-select version): a bare option.click() left the matching option
  // merely highlighted in the still-open menu, never actually selected —
  // react-select's option rows commit the selection on mousedown (the same
  // pattern already confirmed for OPENING these widgets, see
  // clickComboboxTrigger's own comment), so a synthetic "click" alone,
  // with no preceding mousedown/mouseup, never reached that handler.
  // Confirmed real (CNA's Workday "Country Phone Code", tested live in the
  // console): Workday's prompt list ignores mousedown/mouseup/click alone —
  // only pointer events fired at the option's on-screen position selected
  // it, and on the option's TEXT element ([data-automation-id=
  // "promptOption"]), not its wrapper row. Pointer events + coordinates are
  // harmless for every other widget, which keep reacting to the mouse
  // events exactly as before.
  function clickMatchedOption(option) {
    const toggle = option.querySelector('input[type="checkbox"], input[type="radio"]');
    const workdayText =
      option.getAttribute("data-automation-id") === "promptOption"
        ? option
        : option.querySelector('[data-automation-id="promptOption"]');
    const target = toggle || workdayText || option;
    const rect = target.getBoundingClientRect();
    const opts = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      clientX: rect.left + rect.width / 2,
      clientY: rect.top + rect.height / 2,
      button: 0,
    };
    const pointer = { ...opts, pointerId: 1, pointerType: "mouse", isPrimary: true };
    if (typeof PointerEvent === "function") {
      target.dispatchEvent(new PointerEvent("pointerover", pointer));
      target.dispatchEvent(new PointerEvent("pointerdown", pointer));
    }
    target.dispatchEvent(new MouseEvent("mousedown", opts));
    if (typeof PointerEvent === "function") target.dispatchEvent(new PointerEvent("pointerup", pointer));
    target.dispatchEvent(new MouseEvent("mouseup", opts));
    target.click();
  }

  // Asks the backend which of the dropdown's ACTUAL rendered option texts
  // best represents the target value — used only as a fallback once plain
  // text matching fails, for cases like a Workday degree LEVEL list
  // ("High School"/"Bachelors"/"Doctorate") against an Indian-education
  // value like "12th / HSC / Intermediate", where no amount of word-overlap
  // captures the mapping. Sends only the option texts + target value, never
  // the page or unrelated profile data.
  async function aiPickBestOption(fieldLabel, targetValue, optionTexts) {
    const response = await sendMessage({
      type: "API_FETCH",
      path: "/api/v1/extension/match-dropdown-options",
      options: {
        method: "POST",
        body: JSON.stringify({ items: [{ fieldLabel, targetValue, options: optionTexts }] }),
      },
    });
    if (!response?.ok) {
      console.warn("[DsAutoapply] match-dropdown-options failed:", response);
      return null;
    }
    return response.data?.matches?.[0] || null;
  }

  // Waits for a popup's role="option" items to render (they appear
  // asynchronously after opening/typing), then returns the best match: text
  // heuristics first, falling back to an AI pick against the options that
  // actually rendered (never invents an option that wasn't shown). Shared by
  // the button-triggered combobox (Degree) and the type-to-search
  // multiselect widget (School, Field of Study, Skills) — same underlying
  // "async listbox of options" shape, different trigger.
  //
  // `excludeOptions` filters out elements that already existed as
  // role="option" BEFORE this specific interaction started — confirmed
  // necessary: a field's already-SELECTED chip keeps role="option" on it
  // permanently (not just while its own dropdown is open), so a later
  // field's global search (no aria-controls to scope to, e.g. Degree) can
  // otherwise pick up an unrelated, already-resolved chip from an earlier
  // field as if it were one of its own options.
  // Confirmed real, serious (Mattel/SmartRecruiters): with no resolvable
  // aria-controls (its id lives in a shadow root the input can't see), the
  // option search fell back to the WHOLE page — and this site leaves a
  // previous dropdown's list open, so each question got matched against
  // ANOTHER question's options ("7" against Airflow's, "MA/MS" against
  // medallion's, "4-6 years" against Education's). The live DOM showed the
  // field's own list inside a close ancestor (<spl-dropdown>, 5 levels up
  // through shadow roots, holding exactly its 4 options). So: the NEAREST
  // composed ancestor of the trigger that contains options is this field's
  // own list. No stale-option exclusion here — inside the field's own
  // widget, a still-open list from an earlier pass is its OWN options
  // (excluding them dropped "No experience with Airflow..." from Airflow).
  // Capped at a few levels so it can't climb to a form-wide container;
  // portaled lists (Workday) never match and keep the old page-wide path.
  const ANCHOR_OPTION_SEARCH_DEPTH = 7;
  // Triggers whose list has been seen INSIDE their own widget at least once
  // (e.g. while gathering options for the AI). For these, a page-wide
  // fallback can only ever find ANOTHER field's leftover open list — this
  // site leaves them open — so it's skipped entirely (see hasOwnOptionList).
  const triggersWithOwnOptionList = new WeakSet();
  function optionsNearAnchor(anchorEl, selector) {
    if (!anchorEl) return [];
    let node = composedParent(anchorEl);
    for (let i = 0; i < ANCHOR_OPTION_SEARCH_DEPTH && node; i++) {
      const found = [
        ...deepQueryAll(node, selector),
        ...(node.shadowRoot ? deepQueryAll(node.shadowRoot, selector) : []),
      ].filter(isRealOptionCandidate);
      if (found.length > 0) {
        triggersWithOwnOptionList.add(anchorEl);
        return [...new Set(found)];
      }
      node = composedParent(node);
    }
    return [];
  }
  function hasOwnOptionList(anchorEl) {
    return !!anchorEl && triggersWithOwnOptionList.has(anchorEl);
  }

  async function waitForBestMatchingOption(scopeEl, desiredText, fieldLabel, excludeOptions, anchorEl) {
    const target = normalize(desiredText);
    if (!target) return null;

    // Confirmed via real logs: a 2-second budget here isn't always enough.
    // "Computer Science" (a common Field of Study term) rendered almost
    // instantly, but "Keshav Memorial Institute of Technology" and "MPC"
    // both hit "zero options rendered" at the old 20x100ms budget despite
    // typing/Enter working correctly (confirmed via added logging) — the
    // site's own search for less-common terms is genuinely slower, likely a
    // remote lookup rather than a local static list. 50x100ms gives that
    // room without making the common, fast case any slower (the loop still
    // breaks the instant options first appear).
    //
    // Attempted fix, REVERTED (KKR/Greenhouse's School/Degree): doubling
    // this budget to 100x100ms (10s) didn't fix either field — they still
    // hit "zero options rendered" at 10 seconds, so this was never a pure
    // patience problem — and it introduced a new regression: stretching
    // one combobox's wait shifted the timing of everything that runs after
    // it, and visa-sponsorship (which had succeeded in every single prior
    // run) failed instead that time. The real cause is still unknown —
    // most likely some form of resource contention across this fill
    // pass's many concurrent requests, not something a longer timeout
    // alone can fix.
    // Confirmed real (BambooHR's Fabric UI widget — Gender/Ethnicity/
    // Disability): its aria-haspopup="true" button opens a plain MUI-style
    // menu whose real, clickable rows are role="menuitem", not the ARIA
    // listbox role="option" every other site handled here uses. Checked
    // only as a fallback (role="option" first) so a real listbox widget
    // elsewhere on the page can't get confused with an unrelated
    // navigation menu's menuitem rows.
    const OPTION_ROLE_SELECTOR = '[role="option"]';
    const MENUITEM_ROLE_SELECTOR = '[role="menuitem"]';
    // Confirmed real (Wellfound's "Years of experience" — an older
    // react-select version, classNamePrefix "select"): its rendered rows
    // carry no ARIA role at all — the diagnostic below showed 0 for both
    // role="option" and role="menuitem" on a real open menu. Its BEM class
    // convention ("select__control", "select__input", ...) means an
    // individual option row is virtually always "<prefix>__option" —
    // checked last since a bare "*__option" substring is a weaker signal
    // than a real ARIA role, but a live, out-of-DOM-order menu portal has
    // nothing else to go on here.
    const CLASS_OPTION_SELECTOR = '[class*="__option"]';

    function collectRenderedOptions() {
      const own = optionsNearAnchor(anchorEl, OPTION_ROLE_SELECTOR);
      if (own.length > 0 || hasOwnOptionList(anchorEl)) return own;
      let found = deepQueryAll(scopeEl, OPTION_ROLE_SELECTOR).filter(isRealOptionCandidate);
      if (excludeOptions) found = found.filter((o) => !excludeOptions.has(o));
      if (found.length === 0) {
        let menuItems = deepQueryAll(scopeEl, MENUITEM_ROLE_SELECTOR).filter(isRealOptionCandidate);
        if (excludeOptions) menuItems = menuItems.filter((o) => !excludeOptions.has(o));
        found = menuItems;
      }
      if (found.length === 0) {
        let gridItems = gridOptionCandidates(scopeEl);
        if (excludeOptions) gridItems = gridItems.filter((o) => !excludeOptions.has(o));
        found = gridItems;
      }
      if (found.length === 0) {
        let classOptions = innermostOnly(deepQueryAll(scopeEl, CLASS_OPTION_SELECTOR)).filter(isRealOptionCandidate);
        if (excludeOptions) classOptions = classOptions.filter((o) => !excludeOptions.has(o));
        found = classOptions;
      }
      return found;
    }

    // Confirmed real, serious (Mattel/SmartRecruiters' Gender dropdown):
    // these lists are often virtualized or otherwise rendered in batches
    // (confirmed via real HTML elsewhere — a react-window-style grid that
    // only mounts the currently-visible rows) — stopping at the very first
    // NONZERO count (the old behavior, with only one extra one-shot
    // recheck afterward) can mean matching against a genuinely incomplete
    // list. Live evidence: the exact same "Male" search found 2 real
    // options on one attempt and 5 on the very next retry — the count was
    // still actively changing, not stable, and "Male" itself wasn't even
    // present in that first incomplete batch. Waiting for the SAME count to
    // show up on two consecutive checks (~200ms apart) before treating the
    // list as finished is a real, structural signal that rendering has
    // actually settled, instead of guessing a fixed extra delay is "enough"
    // — which the single old settle recheck already proved it sometimes
    // isn't.
    let options = [];
    let lastCount = -1;
    let stableStreak = 0;
    for (let attempt = 0; attempt < 50; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      options = collectRenderedOptions();
      if (options.length > 0 && options.length === lastCount) {
        stableStreak++;
        if (stableStreak >= 2) break;
      } else {
        stableStreak = 0;
      }
      lastCount = options.length;
    }

    if (options.length === 0) {
      // Diagnostic only (not a fix): if a widget's real menu items use a
      // different role than "option" (e.g. a plain aria-haspopup="true"
      // button opens a role="menu" with role="menuitem" children, not an
      // ARIA listbox), this tells us so from real evidence next time,
      // instead of guessing which alternate role/selector to widen to.
      console.log(
        "[DsAutoapply] dropdown: zero options rendered while searching for",
        desiredText,
        "— menuitem count:",
        deepQueryAll(scopeEl, '[role="menuitem"]').length,
        "class-option count:",
        deepQueryAll(scopeEl, CLASS_OPTION_SELECTOR).length,
        "listitem count:",
        deepQueryAll(scopeEl, '[role="listitem"], li').length,
      );
      return null;
    }

    // Confirmed real (Paylocity's "Degree Obtained": the first option is
    // a bare "--" placeholder): normalize("--") is the empty string, and
    // `target.includes("")` is true for every target — so the substring
    // check below matched the placeholder row before any real option was
    // even considered. Empty-text and "Select..."-style rows are never a
    // valid answer, so they're excluded from matching entirely.
    // optionText, not .textContent — see optionText's own comment (shadow-
    // DOM option labels read as blank otherwise).
    const matchable = options.filter((o) => {
      const text = normalize(optionText(o));
      return text && !PLACEHOLDER_OPTION_TEXT.test(text);
    });
    const heuristicMatch =
      matchable.find((o) => normalize(optionText(o)) === target) ||
      preferredCountryOption(matchable, target) ||
      closestWholeWordOption(matchable, target) ||
      matchable.find((o) => comboboxTextsMatch(optionText(o), target)) ||
      preferredTechnicalDegreeOption(matchable, desiredText, optionText) ||
      matchable.find((o) => degreeSynonymsMatch(optionText(o), target));
    if (heuristicMatch) return heuristicMatch;
    // A "Yes" answer to a single-option confirmation dropdown (Samsara:
    // "Processing of Personal Data" -> only "Acknowledge/Confirm").
    if (
      target === "yes" &&
      matchable.length === 1 &&
      /\b(acknowledge|acknowledged|confirm|confirmed|agree|agreed|consent|accept|accepted|understand|i have read)\b/.test(normalize(optionText(matchable[0])))
    ) {
      return matchable[0];
    }

    const optionTexts = matchable.map((o) => optionText(o));
    console.log("[DsAutoapply] dropdown: no heuristic match among", options.length, "option(s) for", desiredText, "— asking AI with:", optionTexts);
    const aiPick = await aiPickBestOption(fieldLabel, desiredText, optionTexts);
    if (!aiPick) return null;

    return matchable.find((o) => optionText(o) === aiPick) || null;
  }

  // Opens a custom dropdown purely to read its real option texts (not to
  // pick one), then closes it again via a SECOND click on the same trigger
  // — a targeted, in-widget toggle, not a foreign Escape/click-outside
  // signal. That distinction matters: closeAnyOpenPopup above documents in
  // detail why synthesizing Escape or a body click to dismiss a leftover
  // dropdown ended up closing an entire "Apply for this job" modal on
  // Greenhouse instead — a second click on the exact element that opened
  // the popup doesn't bubble to an ancestor's dismiss-on-outside-click
  // listener the way those did. Used so the AI-fill flow can hand a
  // dropdown's ACTUAL choices to the AI up front, instead of letting it
  // guess blind and only checking the guess against real options as a
  // fallback once Insert is clicked.
  // Confirmed real (BambooHR's Fabric UI widget — Gender/Ethnicity/
  // Disability/State/Highest Education all use it): its real, clickable
  // rows are role="menuitem" (a plain MUI-style menu), not the ARIA
  // listbox role="option" every other site handled here uses — checked
  // only as a fallback, and only once role="option" comes up empty, so a
  // real listbox elsewhere on the page can't get confused with an
  // unrelated navigation menu's menuitem rows. See waitForBestMatchingOption
  // for the same fallback, applied where an option is actually being
  // matched rather than just listed.
  async function gatherRealOptionOrMenuItemCandidates(scope, existingOptions, anchorEl) {
    const own = optionsNearAnchor(anchorEl, '[role="option"]');
    if (own.length > 0 || hasOwnOptionList(anchorEl)) return own;
    let candidates = deepQueryAll(scope, '[role="option"]').filter(isRealOptionCandidate);
    candidates = candidates.filter((o) => !existingOptions.has(o));
    if (candidates.length === 0) {
      let menuItems = deepQueryAll(scope, '[role="menuitem"]').filter(isRealOptionCandidate);
      menuItems = menuItems.filter((o) => !existingOptions.has(o));
      candidates = menuItems;
    }
    if (candidates.length === 0) candidates = gridOptionCandidates(scope).filter((o) => !existingOptions.has(o));
    return candidates;
  }

  // ARIA grid popups (aria-haspopup="grid") — confirmed real (Ford's Oracle
  // Recruiting "cx-select": Gender, Street, ZIP): each choice is a
  // role="row"/"gridcell", never role="option", so the whole list was read
  // as ONE run-together option ("FemaleMale"). Rows first (one per choice);
  // a row's lone cell otherwise.
  function gridOptionCandidates(scope) {
    const rows = deepQueryAll(scope, '[role="row"]').filter((r) => (r.textContent || "").trim() && isRealOptionCandidate(r));
    if (rows.length) return rows;
    return deepQueryAll(scope, '[role="gridcell"]').filter((c) => (c.textContent || "").trim() && isRealOptionCandidate(c));
  }

  // Drops elements that contain another element of the same list — a
  // class match like "__option" also hits the "__options" CONTAINER, whose
  // text is every option run together.
  function innermostOnly(elements) {
    return elements.filter((el) => !elements.some((other) => other !== el && el.contains(other)));
  }

  // Shares fillCustomCombobox's lock (see comboboxFillChain) — it opens a
  // dropdown too, and must never overlap with a fill in progress.
  function gatherComboboxOptions(button) {
    const run = comboboxFillChain.then(() => gatherComboboxOptionsNow(button));
    comboboxFillChain = run.catch(() => {});
    return run;
  }

  async function gatherComboboxOptionsNow(button) {
    const existingOptions = new Set(deepQueryAll(null, '[role="option"], [role="menuitem"]'));
    clickComboboxTrigger(button);

    const controlsId = button.getAttribute("aria-controls");
    const scope = (controlsId && document.getElementById(controlsId)) || document;
    const anchor = scope === document ? button : null; // see optionsNearAnchor

    // Confirmed real, serious (same class of bug as waitForBestMatchingOption
    // above, see its own comment): stopping at the first nonzero count can
    // mean gathering an incomplete batch of a virtualized/batch-rendered
    // list. Waiting for the same count on two consecutive checks before
    // treating it as finished catches the rest of the list without
    // guessing at a fixed extra delay.
    let options = [];
    let lastCount = -1;
    let stableStreak = 0;
    for (let attempt = 0; attempt < 50; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      options = await gatherRealOptionOrMenuItemCandidates(scope, existingOptions, anchor);
      if (options.length > 0 && options.length === lastCount) {
        stableStreak++;
        if (stableStreak >= 2) break;
      } else {
        stableStreak = 0;
      }
      lastCount = options.length;
    }

    // Confirmed real (same BambooHR widget): the page's OWN menu-
    // positioning script can throw an uncaught exception while handling
    // our click, leaving zero items rendered on the first open — a
    // page-side bug, not something about how the click was dispatched.
    // One retry (close, reopen, wait again) costs nothing when options
    // were already found, and gives the page's own script a second,
    // often-successful attempt when it wasn't.
    if (options.length === 0) {
      clickComboboxTrigger(button);
      await new Promise((resolve) => setTimeout(resolve, 200));
      clickComboboxTrigger(button);
      lastCount = -1;
      stableStreak = 0;
      for (let attempt = 0; attempt < 50; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        options = await gatherRealOptionOrMenuItemCandidates(scope, existingOptions, anchor);
        if (options.length > 0 && options.length === lastCount) {
          stableStreak++;
          if (stableStreak >= 2) break;
        } else {
          stableStreak = 0;
        }
        lastCount = options.length;
      }
    }

    const texts = [...new Set(options.map((o) => optionText(o)).filter((t) => t && !PLACEHOLDER_OPTION_TEXT.test(normalize(t))))];
    clickComboboxTrigger(button); // toggle closed again via the same trigger
    // Confirmed real (3M's Workday): that toggle can leave the list open,
    // which breaks the next fill's "already visible" snapshot. Make sure.
    await new Promise((resolve) => setTimeout(resolve, 150));
    if (button.getAttribute("aria-expanded") === "true") dismissOpenCombobox(button);
    console.log(
      "[DsAutoapply] gathered", texts.length, "real option(s) for combobox:",
      labelForField(button) || button.getAttribute("aria-label") || button.id
    );
    if (texts.length === 0) {
      console.log("[DsAutoapply] combobox rendered zero role=\"option\"/role=\"menuitem\" elements on open — this widget may use a different markup shape our scanner doesn't recognize yet");
    }
    return texts;
  }

  // Custom combobox widgets (Workday's "Select One" pattern — a <button
  // aria-haspopup="listbox"> that opens a popup list on click, confirmed via
  // real HTML: not a native <select>, so there's no value/event API for it).
  // Filling one means opening it, waiting for its options to render
  // asynchronously, and clicking the one whose text matches — this same
  // widget shape covers Degree here and was already flagged earlier for
  // custom Yes/No questions and Prefix/Gender fields, so it's built once,
  // generically, rather than one-off per field.
  // Confirmed real, serious (Mattel/SmartRecruiters): several suggestion
  // inserts fire at once, so 4 dropdowns were open and being typed into
  // simultaneously — each read whichever list happened to be rendered
  // ("Advanced SQL..." matched against Education's 9 options), and focus
  // jumping between them made even correct clicks not stick (Race and
  // Gender, which fill fine one at a time). A promise-chain lock makes
  // every combobox fill run strictly one after another.
  let comboboxFillChain = Promise.resolve();

  // Types the saved street/ZIP into an address-lookup box and picks the
  // suggestion that is exactly this address: ZIP -> a suggestion starting
  // with that ZIP ("75080, Dallas, Collin, TX"); street -> one starting with
  // the saved street AND naming the saved city. Returns the picked text or
  // null (nothing picked, the box is cleared).
  async function fillAddressLookupCombobox(input, key, value, fieldLabel) {
    const want = normalize(value);
    const city = normalize(profile?.addressCity || "");
    if (!want) return null;
    input.focus();
    // Street: type what a person would — house number + first word ("1500
    // Marilla"). Confirmed real (Ford's Oracle Recruiting): that returned
    // "1500 MARILLA ST, DALLAS, TEXAS[, 75201]"; the full "1500 Marilla St"
    // found no match. The match below still requires the whole saved street.
    typeStringInto(input, key === "addressStreet" ? searchPrefixFor(value) : value);
    const zip = normalize(profile?.addressPostalCode || "");
    const isMatch = (t) => {
      const n = normalize(t);
      if (key === "addressPostalCode") return n.split(" ")[0] === want.split(" ")[0];
      return n.startsWith(want) && (!city || containsWholeWords(n, city));
    };
    let option = null;
    let seen = [];
    for (let i = 0; i < 40 && !option; i++) {
      await new Promise((resolve) => setTimeout(resolve, 150));
      const visible = innermostOnly(deepQueryAll(null, '[role="option"], [role="row"], [role="gridcell"]').filter(isVisible));
      seen = visible.map((o) => optionText(o).trim());
      const matches = visible.filter((o) => isMatch(optionText(o)));
      // Prefer the suggestion that also carries the saved ZIP.
      option = (zip && matches.find((o) => containsWholeWords(normalize(optionText(o)), zip))) || matches[0] || null;
    }
    if (!option) {
      console.log("[DsAutoapply] address lookup: no suggestion is", value, city ? `in ${city}` : "", "-> ", fieldLabel, "| suggestions seen:", seen.slice(0, 8));
      typeStringInto(input, "");
      dismissOpenCombobox(input);
      return null;
    }
    const text = optionText(option).trim();
    clickMatchedOption(option);
    await new Promise((resolve) => setTimeout(resolve, 300));
    console.log("[DsAutoapply] address lookup picked:", text, "->", fieldLabel);
    return text;
  }

  // closeComboboxPopup() is a deliberate no-op; this actually closes an open
  // dropdown (Escape on its trigger — Workday, react-select and most ARIA
  // listboxes honor it) when a later step needs it closed.
  function dismissOpenCombobox(button) {
    // Workable: Escape reaches its form and closes the whole application
    // (back to the job's Apply button) — leave the box instead there.
    if (/(^|\.)workable\.com$/.test(location.hostname)) {
      button.blur?.();
      button.dispatchEvent(new Event("blur", { bubbles: true }));
      return;
    }
    const esc = { key: "Escape", code: "Escape", keyCode: 27, which: 27, bubbles: true, cancelable: true };
    button.dispatchEvent(new KeyboardEvent("keydown", esc));
    button.dispatchEvent(new KeyboardEvent("keyup", esc));
  }

  // Last resort for a dropdown whose options DO render but the generic fill
  // missed (see the referral branch): click the option whose text is
  // EXACTLY wantedText — among the options already showing, else after
  // opening the list. Never a near match.
  async function pickComboboxOptionDirect(button, wantedText) {
    const want = normalize(wantedText);
    const findShowing = () =>
      deepQueryAll(null, '[role="option"], [role="menuitem"], [data-automation-id="promptOption"]')
        .filter(isVisible)
        .find((o) => normalize(optionText(o)) === want);
    let option = findShowing();
    if (!option) {
      clickComboboxTrigger(button);
      for (let i = 0; i < 25 && !option; i++) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        option = findShowing();
      }
    }
    if (!option) {
      console.log("[DsAutoapply] direct pick: no showing option exactly", wantedText);
      dismissOpenCombobox(button);
      return false;
    }
    option.scrollIntoView?.({ block: "nearest" });
    clickMatchedOption(option);
    await new Promise((resolve) => setTimeout(resolve, 400));
    const shown = normalize(comboboxDisplayText(button));
    console.log("[DsAutoapply] direct pick: clicked", optionText(option), "— box now shows", JSON.stringify(shown));
    return shown === want || containsWholeWords(shown, want);
  }
  function fillCustomCombobox(...args) {
    const run = comboboxFillChain.then(() => fillCustomComboboxNow(...args));
    comboboxFillChain = run.catch(() => {});
    return run;
  }

  async function fillCustomComboboxNow(button, desiredText, fieldLabel, searchTermOverride) {
    closeAnyOpenPopup();
    // Diagnostic only (not a fix yet): School/Degree/Discipline and the
    // authorization Yes/No combobox all hit "zero options rendered" on
    // KKR/Greenhouse, but only late in a fill pass, after a lot of other
    // DOM-mutating work (AI-answered fields, other field reveals) happened
    // in between the field first being found and this actually running.
    // The leading real-world cause of "click/type did nothing, nothing
    // opened" for a reference held that long is the page having re-rendered
    // and replaced this exact node in the meantime (React's key-based
    // remounting) — clicking/typing into a detached node is silently a
    // no-op, indistinguishable from a slow-to-render widget without this
    // check. Logged rather than guessed at, so the next real run confirms
    // or rules this out before any fix is built around it.
    if (!button.isConnected) {
      console.warn("[DsAutoapply] combobox trigger is DETACHED from the document (the page likely re-rendered this field since it was first found) — clicking/typing into it can't do anything:", fieldLabel);
    }
    // Only options VISIBLE before opening count as "already there" (stale
    // selected chips). Confirmed real (Paylocity's react-widgets dropdowns —
    // "Have you applied/worked with us before?"): the list's <li
    // role="option"> rows sit permanently in the DOM inside a hidden popup,
    // so snapshotting every role="option" excluded the real options too and
    // the search always ended "zero options rendered".
    const existingOptions = new Set(deepQueryAll(null, '[role="option"]').filter(isVisible));
    clickComboboxTrigger(button);

    // Confirmed real (a react-select country picker — ~195 entries):
    // opening the popup with an empty search only renders a partial/first
    // batch of options (virtualized or otherwise capped), so a target deep
    // in the alphabet ("India") never appears no matter how long
    // waitForBestMatchingOption polls — there's simply nothing more to
    // find. Typing the target into the trigger (when it IS the actual
    // search input, not a plain non-typeable button) makes the widget
    // filter its OWN list down to matching entries, which is what actually
    // surfaces it. typeStringInto (not typeCharacterByCharacter) is used
    // deliberately: the latter blurs the field when done, which would
    // close this popup before a match can be read/clicked.
    // Confirmed real (KKR/Greenhouse's Degree/Discipline — see
    // degreeSearchTerm/fieldOfStudySearchTerm): for a REMOTE, term-filtered
    // search widget, what gets TYPED and what gets MATCHED against don't
    // have to be the same string — typing the literal stored value can
    // return zero results server-side even when a real, correct option
    // exists under a differently-worded search term. desiredText always
    // stays the real match target either way.
    // Never for a bare Yes/No target — confirmed real (Samsara's "Processing
    // of Personal Data", whose only option is "Acknowledge/Confirm"): typing
    // "Yes" filtered that option out, leaving nothing to match. Yes/No
    // lists are short; matching against the full list (heuristics + AI)
    // also covers "No, I don't have a disability"-style wordings.
    const isBareYesNo = /^(yes|no)$/.test(normalize(desiredText)) && !searchTermOverride;
    const textToType = isBareYesNo ? "" : searchTermOverride || desiredText;
    if (button.tagName === "INPUT" && textToType) {
      typeStringInto(button, textToType);
    }

    const controlsId = button.getAttribute("aria-controls");
    const scope = (controlsId && document.getElementById(controlsId)) || document;
    // Only when aria-controls didn't pin the list down — see optionsNearAnchor.
    const anchor = scope === document ? button : null;
    let match = await waitForBestMatchingOption(scope, desiredText, fieldLabel, existingOptions, anchor);

    // Confirmed real (BambooHR's Gender/Ethnicity/Disability menu): the
    // page's OWN menu-positioning script threw an uncaught exception while
    // handling our click ("t.closest is not a function" inside its own
    // bundle), leaving the popup with zero rendered items on the first
    // open — a page-side bug, not something about how the click was
    // dispatched, so it could just as easily hit a real user's first click
    // too. One retry (close, reopen, wait again) costs nothing when a
    // match was already found, and gives the page's own script a second,
    // often-successful attempt when it wasn't.
    if (!match) {
      // Confirmed real (Mattel/SmartRecruiters' "highest level of
      // education"): the typed value itself can be the problem — "Master's
      // Degree" filters a "High School | ... | MA/MS | MBA | PHD" list down
      // to NOTHING, so retrying with the same text still shows zero
      // options. Clear the typed search before reopening, so the retry
      // sees the FULL list and heuristics/AI can pick from it (confirmed in
      // the console: clearing the text re-renders all 9 options).
      if (button.tagName === "INPUT" && textToType) {
        typeStringInto(button, "");
      }
      clickComboboxTrigger(button);
      await new Promise((resolve) => setTimeout(resolve, 200));
      clickComboboxTrigger(button);
      match = await waitForBestMatchingOption(scope, desiredText, fieldLabel, existingOptions, anchor);
    }

    if (!match) {
      console.log("[DsAutoapply] combobox: no matching option found (checked existing + AI fallback) for target:", desiredText, "->", fieldLabel);
      closeComboboxPopup();
      return false;
    }

    console.log("[DsAutoapply] combobox picking option:", optionText(match), "for target:", desiredText, "->", fieldLabel);
    clickMatchedOption(match);
    // Confirmed real (Wellfound's react-select "Years of experience"):
    // belt-and-suspenders on top of clickMatchedOption's own mousedown fix
    // — an actual person confirmed Enter is what reliably commits the
    // highlighted option on this widget. Only for the INPUT-as-trigger
    // shape (react-select's own pattern here); harmless no-op on an
    // already-closed dropdown for anything else.
    // Confirmed real, serious (Samsara/Greenhouse react-select): the click
    // didn't commit, and Enter then selected react-select's HIGHLIGHTED
    // option — the first filtered match ("Cis-man" while searching "man")
    // — not the "Man" just picked. Move the highlight onto our option first
    // (react-select reports it via aria-activedescendant = option id); if
    // it can't be moved there, skip Enter rather than commit a wrong answer.
    if (button.tagName === "INPUT") {
      await new Promise((resolve) => setTimeout(resolve, 60));
      const stillOpen = button.getAttribute("aria-expanded") === "true";
      const tracksHighlight = button.hasAttribute("aria-activedescendant");
      let onOurOption = !stillOpen || !tracksHighlight || !match.id;
      if (stillOpen && tracksHighlight && match.id) {
        for (let i = 0; i < 80 && button.getAttribute("aria-activedescendant") !== match.id; i++) {
          button.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", code: "ArrowDown", keyCode: 40, which: 40, bubbles: true, cancelable: true }));
          await new Promise((resolve) => setTimeout(resolve, 15));
        }
        onOurOption = button.getAttribute("aria-activedescendant") === match.id;
        if (!onOurOption) console.warn("[DsAutoapply] couldn't move the highlight onto", optionText(match), "— not pressing Enter:", fieldLabel);
      }
      if (onOurOption) dispatchEnterKey(button);
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
    // Confirmed real, serious (KKR/Greenhouse): this used to return true
    // unconditionally right here — "a matching option was found and
    // clicked" isn't the same thing as "the page actually accepted it".
    // Two screening comboboxes on the same form reported "filled" in the
    // sidebar while still visibly showing their placeholder afterward; a
    // third (workedHereBefore), clicked the exact same way moments later,
    // stuck fine — inconsistent enough to be a real race with the page's
    // own re-render, not a one-off fluke. Same "does the visible text now
    // look like a real answer, not a placeholder" check this function's own
    // caller already uses to decide "already answered" before ever
    // attempting a fill — reused here to decide whether THIS attempt
    // actually worked, instead of trusting that dispatching the click was
    // enough.
    // Confirmed real (Mattel/SmartRecruiters): the selection shows up well
    // after 150ms, so correctly-filled dropdowns were reported "Couldn't
    // find a matching option". Poll briefly instead of one early look.
    // Also accept the input's OWN value reading exactly the chosen option —
    // confirmed real (Mattel): comboboxDisplayText reads surrounding
    // container text, which still held the open list (>100 chars → ""),
    // so correct picks visibly in the box were reported "didn't stick".
    const pickedText = normalize(optionText(match));
    const stuck = (text) =>
      (button.tagName === "INPUT" && pickedText && normalize(button.value) === pickedText) ||
      (text && !PLACEHOLDER_OPTION_TEXT.test(text));
    let resultingText = comboboxDisplayText(button);
    for (let i = 0; i < 12 && !stuck(resultingText); i++) {
      await new Promise((resolve) => setTimeout(resolve, 125));
      resultingText = comboboxDisplayText(button);
    }
    if (!stuck(resultingText)) {
      console.warn("[DsAutoapply] combobox fill didn't stick — still shows a placeholder after clicking:", optionText(match), "->", fieldLabel);
      return false;
    }
    return true;
  }

  // Wraps fillCustomCombobox with a second attempt using each individually
  // split part of a compound stored value ("Straight/Heterosexual",
  // "Hispanic or Latino") when the full string verbatim finds nothing.
  // Confirmed real: typing a slash-joined EEO value into a live-filtering
  // combobox's search returned zero rendered options at all (the widget's
  // real options are worded as single simple terms, e.g. just "Straight"),
  // leaving nothing for waitForBestMatchingOption to even compare against.
  // The full value is still tried first and used whenever it actually works
  // — splitting is only a fallback, never the first attempt.
  // Oracle Recruiting's inline Experience entries (confirmed real, actual
  // HTML — Ford / efds.fa.em5.oraclecloud.com): an "Experience" apply-flow
  // block with an "Add Experience" button that opens an inline form —
  // employerName, jobTitle, Start/End Date as Month + Year cx-select
  // pickers, a "Current Job" checkbox, Employer Country, Achievements — and
  // a footer save button. Each profile job not already shown as a tile is
  // added this way; the site's own "Import profile" (which mislabels jobs)
  // is skipped elsewhere. Stops at the first entry the site won't save.
  let oracleExperienceDone = false;
  async function fillOracleExperienceTiles() {
    if (oracleExperienceDone) return;
    const block = [...document.querySelectorAll("apply-flow-block")].find(
      (b) => normalize(b.querySelector(".apply-flow-block__title")?.textContent || "") === "experience",
    );
    if (!block) return;
    const jobs = profile?.experience || [];
    if (!jobs.length) return;
    oracleExperienceDone = true;
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const tileText = () => [...block.querySelectorAll(".apply-flow-profile-item-tile__summary")].map((t) => normalize(t.getAttribute("aria-label") || t.textContent || ""));
    const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
    const pickMonthYear = async (prefix, iso) => {
      const d = iso ? new Date(iso) : null;
      if (!d || Number.isNaN(d.getTime())) return;
      const month = block.querySelector(`input[id^="month-${prefix}"]`);
      const year = block.querySelector(`input[id^="year-${prefix}"]`);
      const m = d.getUTCMonth();
      // Confirmed real (Ford): "January" was reported picked but the Month
      // box stayed empty, so the entry couldn't save ("enter the whole
      // date"). Success = the box itself shows a value; else next format,
      // then a direct click on the exact option.
      const shows = (input) => !!(input.value || "").trim();
      // Direct click on the exact option first — fast; typing into Ford's
      // month search matched nothing and cost ~5s per date before falling
      // back. The typed path stays as the fallback (years type fine).
      const pick = async (input, texts, label) => {
        for (const text of texts) {
          if (await pickComboboxOptionDirect(input, text)) {
            await sleep(150);
            if (shows(input)) return true;
          }
        }
        for (const text of texts) {
          await fillCustomComboboxBestEffort(input, text, label);
          await sleep(200);
          if (shows(input)) return true;
          dismissOpenCombobox(input);
        }
        console.warn("[DsAutoapply] Oracle experience: couldn't set", label, "— tried", texts);
        return false;
      };
      if (month) await pick(month, [MONTHS[m], MONTHS[m].slice(0, 3), String(m + 1).padStart(2, "0"), String(m + 1)], `${prefix} month`);
      if (year) await pick(year, [String(d.getUTCFullYear())], `${prefix} year`);
    };

    for (const job of jobs) {
      await fillCheckpoint();
      const title = (job.title || "").trim();
      const company = (job.company || "").trim();
      if (!company && !title) continue;
      const shown = tileText();
      if (shown.some((t) => (title && t.includes(normalize(title)) && (!company || t.includes(normalize(company)))) || (company && t.includes(normalize(company)) && !title))) {
        console.log("[DsAutoapply] Oracle experience: already listed —", title, "@", company);
        continue;
      }
      const addButton = block.querySelector("button.apply-flow-profile-item-tile__new-tile");
      if (!addButton || addButton.disabled) {
        recordResult("skipped", "Experience", `Couldn't add "${title} at ${company}" — the page's Add Experience button isn't available (finish or delete the open entry first)`);
        return;
      }
      addButton.click();
      let employer = null;
      for (let i = 0; i < 30 && !employer; i++) {
        await sleep(100);
        employer = block.querySelector('.profile-item-content input[name="employerName"]');
      }
      if (!employer) {
        recordResult("skipped", "Experience", "The Add Experience form didn't open — please add the jobs directly");
        return;
      }
      setNativeValue(employer, company);
      const jobTitle = block.querySelector('.profile-item-content input[name="jobTitle"]');
      if (jobTitle) setNativeValue(jobTitle, title);
      await pickMonthYear("startDate", job.startDate);
      if (job.current) {
        const current = block.querySelector('.profile-item-content input[id*="currentJobFlag"]');
        if (current && !current.checked) {
          (block.querySelector(`label[for="${CSS.escape(current.id)}"]`) || current).click();
          await sleep(150);
          if (!current.checked) current.click();
        }
      } else {
        await pickMonthYear("endDate", job.endDate);
      }
      const country = block.querySelector('.profile-item-content input[name="countryCode"]');
      if (country && !country.value && profile?.addressCountry) await fillCustomComboboxBestEffort(country, profile.addressCountry, "Employer Country");
      const achievements = block.querySelector('.profile-item-content textarea[name="achievements"]');
      const bullets = Array.isArray(job.achievements) ? job.achievements.filter(Boolean) : [];
      if (achievements && bullets.length) typeCharacterByCharacter(achievements, bullets.map((b) => `• ${b}`).join("\n").slice(0, 3900));

      block.querySelector(".profile-item-footer .save-btn")?.click();
      let closed = false;
      for (let i = 0; i < 40 && !closed; i++) {
        await sleep(150);
        closed = !block.querySelector(".profile-item-content");
      }
      if (!closed) {
        console.warn("[DsAutoapply] Oracle experience: the site didn't accept the entry —", title, "@", company);
        recordResult("skipped", "Experience", `"${title} at ${company}" needs a field fixed in the open form, then click its Add Experience button`);
        return;
      }
      recordResult("filled", "Experience", `${title} at ${company}`);
      await sleep(300);
    }
  }

  async function fillCustomComboboxBestEffort(button, desiredText, fieldLabel, searchTermOverride) {
    if (await fillCustomCombobox(button, desiredText, fieldLabel, searchTermOverride)) return { filled: true, value: desiredText };

    const parts = desiredText.split(/\s*(?:\/|,|\bor\b)\s*/i).map((p) => p.trim()).filter(Boolean);
    if (parts.length <= 1) return { filled: false, value: desiredText };

    for (const part of parts) {
      if (await fillCustomCombobox(button, part, fieldLabel)) return { filled: true, value: part };
    }
    return { filled: false, value: desiredText };
  }

  // Workday's live-search often narrows to ZERO results against a long,
  // oddly-punctuated resume-parsed phrase ("Computer Science (Artificial
  // Intelligence & Machine Learning)") — confirmed: typing the full string
  // returned no options at all. A short prefix (first couple of words, cut
  // at the first comma/parenthesis) reliably returns a broad candidate set
  // that the matching step can then choose from. The full text is still
  // used as the match TARGET, only the typed search term is shortened.
  function searchPrefixFor(text) {
    const cut = text.search(/[(,]/);
    const base = (cut > 0 ? text.slice(0, cut) : text).trim();
    const words = base.split(/\s+/).filter(Boolean);
    return words.slice(0, 2).join(" ") || text;
  }

  const OTHER_OPTION_PATTERNS = ["other", "others", "not listed", "none of the above"];

  // Institution names especially are often just not in a site's curated
  // list (a smaller/regional college the ATS's own database doesn't have)
  // — rather than leave the field empty, look for a generic "Other/Others"
  // catch-all option and select that instead of nothing. Opt-in per caller
  // (institution only) — picking "Other" wouldn't make sense for Field of
  // Study or Skills.
  async function trySelectOtherOption(searchInput, excludeOptions) {
    closeAnyOpenPopup();
    typeStringInto(searchInput, "Other");
    await new Promise((resolve) => setTimeout(resolve, 350));
    const alreadyOpen = deepQueryAll(null, '[role="option"]')
      .filter((o) => !excludeOptions?.has(o))
      .some(isRealOptionCandidate);
    if (!alreadyOpen) dispatchEnterKey(searchInput);

    let options = [];
    for (let attempt = 0; attempt < 20; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      options = deepQueryAll(null, '[role="option"]').filter(isRealOptionCandidate);
      if (excludeOptions) options = options.filter((o) => !excludeOptions.has(o));
      if (options.length > 0) break;
    }

    const match = options.find((o) => OTHER_OPTION_PATTERNS.some((p) => matchesWholeWord(normalize(optionText(o)), p)));
    if (!match) closeAnyOpenPopup();
    return match || null;
  }

  // Workday's "multiselect" search widget (School, Field of Study, Skills):
  // typing into its search box triggers a live-search dropdown of
  // role="option" checkbox items — plain setNativeValue only opens that
  // dropdown, it never actually selects anything, so the field silently
  // reverts to empty. Filling one means typing to trigger the search,
  // waiting for results, then clicking the best match — once per desired
  // value, so it doubles as the multi-value (skills) case.
  const MULTISELECT_CHIP_SELECTOR = '[data-automation-id="selectedItem"]';

  async function fillMultiselectSearch(searchInput, desiredTexts, fieldLabel, { fallbackToOther = false, retryWithKeyWord = false } = {}) {
    let filledAny = false;
    const descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(searchInput), "value");

    for (const text of desiredTexts) {
      await fillCheckpoint();
      if (!text) continue;

      closeAnyOpenPopup();
      // Snapshot BEFORE typing — excludes any already-selected chip from an
      // earlier term/field (which keeps role="option" on it permanently,
      // not just while its own dropdown is open) from being picked up as if
      // it were one of THIS search's results.
      const existingOptions = new Set(deepQueryAll(null, '[role="option"]'));
      const chipsBefore = new Set(deepQueryAll(null, MULTISELECT_CHIP_SELECTOR));
      const typedPrefix = searchPrefixFor(text);
      typeStringInto(searchInput, typedPrefix);
      console.log("[DsAutoapply] multiselect: typed", JSON.stringify(typedPrefix), "into search box for", fieldLabel, "— input.value is now", JSON.stringify(searchInput.value));

      // Some of these widgets (confirmed: Workday's Skills field, per its
      // real HTML) only run their search once Enter is pressed — plain
      // typing alone never triggers it, which is why this reported "zero
      // options rendered" earlier despite the field visibly working when a
      // human typed the same text. Others (confirmed: School, Field of
      // Study) already live-search as you type. Only send Enter if nothing
      // has rendered yet, so an already-open live-search result list can't
      // get its top item accidentally committed by an unnecessary Enter.
      await new Promise((resolve) => setTimeout(resolve, 350));
      const alreadyOpen = deepQueryAll(null, '[role="option"]')
        .filter((o) => !existingOptions.has(o))
        .some(isRealOptionCandidate);
      console.log("[DsAutoapply] multiselect:", fieldLabel, "— alreadyOpen after 350ms:", alreadyOpen, "; dispatching Enter:", !alreadyOpen);
      if (!alreadyOpen) dispatchEnterKey(searchInput);

      let match = await waitForBestMatchingOption(null, text, fieldLabel, existingOptions);
      // Workday's school/field-of-study search is a SERVER lookup — results
      // can land after the first wait (confirmed real, Analog Devices: the
      // user saw "Trine University" appear only once it had loaded). Give it
      // one more, longer look before giving up — and above all before
      // settling for "Other" while the real school is still loading.
      if (!match) {
        console.log("[DsAutoapply] multiselect: no results yet for", text, "— waiting longer for the search to load");
        await new Promise((resolve) => setTimeout(resolve, 2500));
        match = await waitForBestMatchingOption(null, text, fieldLabel, existingOptions);
      }

      // Confirmed real (Workday Field of Study, "Electrical and Electronics
      // Engineering"): the two-word search "Electrical and" found nothing,
      // though "Electrical Engineering" is in the list. Field of Study only
      // (never Skills/School, where a one-word search would pick a
      // different skill or school): search the stored value's first real
      // word and match against the full value as usual.
      if (!match && retryWithKeyWord) {
        const keyWord = (text.match(/[A-Za-z][A-Za-z&]{3,}/g) || []).find((w) => !/^(and|with|the|from)$/i.test(w));
        if (keyWord && normalize(keyWord) !== normalize(typedPrefix)) {
          descriptor.set.call(searchInput, "");
          searchInput.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
          typeStringInto(searchInput, keyWord);
          console.log("[DsAutoapply] multiselect: nothing for", JSON.stringify(typedPrefix), "— searching", JSON.stringify(keyWord), "for", fieldLabel);
          await new Promise((resolve) => setTimeout(resolve, 350));
          const opened = deepQueryAll(null, '[role="option"]')
            .filter((o) => !existingOptions.has(o))
            .some(isRealOptionCandidate);
          if (!opened) dispatchEnterKey(searchInput);
          match = await waitForBestMatchingOption(null, text, fieldLabel, existingOptions);
        }
      }

      if (!match && fallbackToOther) {
        match = await trySelectOtherOption(searchInput, existingOptions);
        if (match) console.log("[DsAutoapply] multiselect falling back to 'Other' option for:", text);
      }

      if (match) {
        // Confirmed real (Bose's Workday Skills): Enter alone already adds an
        // exact hit as a chip, and each chip is itself a role="option" (with
        // a DELETE_charm inside) — so the match was that fresh chip or the
        // now-ticked row, and clicking it toggled the skill straight back
        // off. Matching is unchanged; only that one click is skipped.
        const label = normalize(optionText(match));
        const addedAlready = () =>
          match.closest(MULTISELECT_CHIP_SELECTOR) ||
          match.querySelector('[data-automation-id="DELETE_charm"]') ||
          match.querySelector('input[type="checkbox"]:checked') ||
          deepQueryAll(null, MULTISELECT_CHIP_SELECTOR).some((c) => !chipsBefore.has(c) && normalize(c.textContent) === label);
        if (addedAlready()) {
          console.log("[DsAutoapply] multiselect: Enter already added", text, "->", optionText(match), "— not clicking (it would remove it)");
        } else {
          clickMatchedOption(match);
          console.log("[DsAutoapply] multiselect matched:", text, "->", optionText(match));
        }
        filledAny = true;
        await new Promise((resolve) => setTimeout(resolve, 200));
      } else {
        console.log("[DsAutoapply] multiselect no match found for:", text);
        closeAnyOpenPopup();
      }

      // Clear the search box before the next term — most of these widgets
      // reset it themselves after a selection, clear defensively in case
      // this one doesn't (and to discard an unmatched leftover search too).
      if (searchInput.value) {
        descriptor.set.call(searchInput, "");
        searchInput.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
      }
    }

    closeAnyOpenPopup();

    searchInput.blur();
    searchInput.dispatchEvent(new Event("blur", { bubbles: true, composed: true }));
    return filledAny;
  }

  function isMultiselectSearchBox(field) {
    return (
      field.getAttribute("data-automation-id") === "searchBox" ||
      !!field.closest('[data-uxi-widget-type="multiselect"]')
    );
  }

  // iCIMS's own reusable "styled dropdown" widget (confirmed real via
  // actual HTML, Johns Hopkins APL: Degree type/Major/School all share it):
  // the real, form-submitted <select> is visually hidden (class
  // "dropdown-hide") and paired with a sibling <a role="combobox"
  // id="<fieldId>_icimsDropdown"> that shows the chosen text, plus a
  // <ul id="<fieldId>_dropdown-results"> of role="option" <li>s. The real
  // <select> itself starts with just one empty/legacy <option> and never
  // gains real ones on its own — fillStructuredField's plain-<select>
  // branch (which only ever reads field.options) can never find a match
  // here, so it always failed outright ("Degree type" stayed on "— Make a
  // Selection —" even though the candidate's actual degree was known).
  // Confirmed real, serious bug via actual DevTools output ("Duplicate
  // form field id in the same form"): iCIMS's own DOM rebuild (revealing a
  // new repeated entry) can leave two different entries' otherwise-
  // identical widgets sharing the same id. document.getElementById always
  // resolves to the FIRST matching element in the document regardless of
  // which entry actually owns the id being asked for — "Is this your
  // current job?" for one entry could silently open and click inside a
  // completely different entry's identical-looking Yes/No widget, which
  // is exactly consistent with the observed symptom (the wrong entry's
  // dropdown changing, or one entry's dropdown never changing while a
  // different one's does). Locating the trigger/results elements
  // relative to `field` itself via direct DOM traversal — the trigger
  // <a> and results container are always its next two siblings in this
  // widget's markup — is immune to id collisions anywhere else on the
  // page, unlike a global id lookup.
  function isIcimsCustomDropdown(field) {
    return field.tagName === "SELECT" && !!field.nextElementSibling?.matches('a.dropdown-select[role="combobox"]');
  }

  // icimsdropdown-search tells us whether typing narrows the list (School/
  // Major — a large list) or every option is already static in the DOM
  // (Degree type — a short fixed list) — typing into a search box that
  // doesn't exist/do anything would just waste the wait time
  // waitForBestMatchingOption already budgets for real narrowing.
  async function fillIcimsCustomDropdown(field, desiredText, fieldLabel, { fallbackToOther = false } = {}) {
    const trigger = field.nextElementSibling;
    if (!trigger || !trigger.matches('a.dropdown-select[role="combobox"]')) return false;
    const resultsContainer = trigger.nextElementSibling;
    closeAnyOpenPopup();
    // Confirmed real via actual HTML: unlike Workday's widgets (where
    // role="option" elements only get created once opened, so a
    // before-open snapshot safely excludes only some OTHER field's
    // leftover options), this widget's <li role="option">s already exist
    // in the DOM before opening — merely hidden, not absent. Snapshotting
    // "existing options" here would exclude the very options we're about
    // to match against. The dedicated per-field results container
    // (queried below) already prevents cross-field leakage on its own, so
    // no exclusion set is needed for this widget at all.
    clickComboboxTrigger(trigger);

    const searchInput =
      field.getAttribute("icimsdropdown-search") === "1"
        ? resultsContainer?.querySelector(".dropdown-search")
        : null;
    if (searchInput) typeStringInto(searchInput, searchPrefixFor(desiredText));

    const scope = resultsContainer || document;
    let match = await waitForBestMatchingOption(scope, desiredText, fieldLabel, null);

    // Institution names especially are often just not in a site's curated
    // list (confirmed real, Johns Hopkins APL: a candidate's real college
    // wasn't among this widget's options) — same "Other, Not Listed"
    // fallback fillMultiselectSearch already uses for this exact case,
    // opt-in per caller (institution only, via fillStructuredField).
    if (!match && fallbackToOther && searchInput) {
      match = await trySelectOtherOption(searchInput, null);
    }

    if (!match) {
      closeAnyOpenPopup();
      return false;
    }
    clickMatchedOption(match);
    await new Promise((resolve) => setTimeout(resolve, 150));
    return true;
  }

  // Same recognize-and-fill flow as fillStructuredSection's plain-field
  // loop, applied to combobox trigger buttons instead of input/select/
  // textarea elements.
  async function fillStructuredComboboxes(container, matchers, entryData) {
    const buttons = container.querySelectorAll('button[aria-haspopup="listbox"]');
    for (const button of buttons) {
      await fillCheckpoint();
      if (button.disabled) continue;
      const fieldLabel = labelForField(button) || button.getAttribute("aria-label") || button.name || button.id;
      const currentText = normalize(visibleText(button) || "");
      // Already has a real selection (not the placeholder) — leave it alone.
      if (currentText && !PLACEHOLDER_OPTION_TEXT.test(currentText)) continue;

      const signature = fieldSignature(button);
      if (attemptedSignatures.has(signature)) continue;

      const key = classifyStructured(button, matchers);
      if (!key) {
        console.log("[DsAutoapply] combobox not recognized:", fieldLabel);
        recordResult("skipped", fieldLabel, "Not recognized as a known field");
        continue;
      }
      // Same reasoning as fillStructuredField's isComboboxField branch: a
      // raw date value was seen typed as search text into an
      // aria-haspopup="listbox" element that classified as startDate/
      // endDate — real date sub-controls (Month/Day/Year) aren't this
      // widget shape, so nothing legitimate is ever lost by refusing to
      // search a dropdown's options for a raw timestamp.
      if (key === "startDate" || key === "endDate") {
        console.log("[DsAutoapply] combobox recognized as", key, "but a date can't be filled via option search — skipping:", fieldLabel);
        continue;
      }

      const value = entryData[key];
      if (value === undefined || value === null || value === "") {
        console.log("[DsAutoapply] combobox recognized as", key, "but no data for it:", fieldLabel);
        recordResult("skipped", fieldLabel, `Recognized as "${key}" but no data on file`);
        continue;
      }

      attemptedSignatures.add(signature);
      const filled = await fillCustomCombobox(button, String(value), fieldLabel);
      recordResult(filled ? "filled" : "skipped", fieldLabel, filled ? String(value) : `Couldn't find a matching option for "${value}"`);
      console.log("[DsAutoapply] combobox", filled ? "filled" : "fill failed", ":", key, "=", value, "->", fieldLabel);
    }
  }

  // Fills only the fields it both recognizes AND has real data for.
  // Recognized-but-no-data fields (e.g. education has no startDate/endDate
  // in our schema, only graduationYear) are left untouched — not marked
  // attempted — so they remain visible to the classify-fields/AI-fill
  // fallbacks instead of being silently locked out.
  // A job entry's own dropdowns that no saved field answers directly —
  // confirmed real (Seagate's SAP SuccessFactors Previous Employment:
  // "Employment Type", "Type of Business", "Employer Country", "Employer
  // State" were all "not recognized", and the AI pass had no value to match
  // them against). Derived from the entry itself: employment type from the
  // title (default Full-time), country/state from its location ("Redmond,
  // WA"), and the business type left to the AI's pick among the REAL
  // options, given the company and title.
  const US_STATE_NAMES = {
    AL: "Alabama", AK: "Alaska", AZ: "Arizona", AR: "Arkansas", CA: "California", CO: "Colorado", CT: "Connecticut", DE: "Delaware",
    DC: "District of Columbia", FL: "Florida", GA: "Georgia", HI: "Hawaii", ID: "Idaho", IL: "Illinois", IN: "Indiana", IA: "Iowa",
    KS: "Kansas", KY: "Kentucky", LA: "Louisiana", ME: "Maine", MD: "Maryland", MA: "Massachusetts", MI: "Michigan", MN: "Minnesota",
    MS: "Mississippi", MO: "Missouri", MT: "Montana", NE: "Nebraska", NV: "Nevada", NH: "New Hampshire", NJ: "New Jersey",
    NM: "New Mexico", NY: "New York", NC: "North Carolina", ND: "North Dakota", OH: "Ohio", OK: "Oklahoma", OR: "Oregon",
    PA: "Pennsylvania", RI: "Rhode Island", SC: "South Carolina", SD: "South Dakota", TN: "Tennessee", TX: "Texas", UT: "Utah",
    VT: "Vermont", VA: "Virginia", WA: "Washington", WV: "West Virginia", WI: "Wisconsin", WY: "Wyoming",
  };
  function usStateFromLocation(location) {
    const parts = (location || "").split(",").map((p) => p.trim()).filter(Boolean);
    for (const part of parts.reverse()) {
      if (US_STATE_NAMES[part.toUpperCase()]) return US_STATE_NAMES[part.toUpperCase()];
      const full = Object.values(US_STATE_NAMES).find((name) => normalize(name) === normalize(part));
      if (full) return full;
    }
    return null;
  }
  function experienceDropdownTarget(fieldLabel, entry) {
    if (!entry?.company) return null;
    const label = normalize(fieldLabel);
    const title = normalize(entry.title || "");
    if (/\b(employment type|job type|type of employment|worker type|employee type|position type)\b/.test(label)) {
      const value = /\bintern(ship)?\b/.test(title) ? "Internship" : /\bcontract(or)?\b/.test(title) ? "Contract" : /\bpart time\b/.test(title) ? "Part-time" : "Full-time";
      return { value, ai: true };
    }
    if (/\b(type of business|business type|industry|sector)\b/.test(label)) {
      return { value: `${entry.company}${entry.title ? ` (${entry.title})` : ""}`, ai: true };
    }
    const state = usStateFromLocation(entry.location);
    if (/\b(employer|company|employment) country\b/.test(label) && state) return { value: "United States", ai: false };
    if (/\b(employer|company|employment) (state|province)\b/.test(label) && state) return { value: state, ai: false };
    return null;
  }
  async function fillExperienceDropdown(field, fieldLabel, target) {
    const isSelect = field.tagName === "SELECT";
    const optionTexts = isSelect ? Array.from(field.options).map((o) => o.textContent.trim()).filter(Boolean) : await gatherComboboxOptions(field);
    let choice = target.value;
    if (target.ai) {
      const exact = optionTexts.find((t) => normalize(t) === normalize(target.value));
      choice = exact || (await aiPickBestOption(fieldLabel, target.value, optionTexts.filter((t) => !PLACEHOLDER_OPTION_TEXT.test(normalize(t)) && !/^no selection$/.test(normalize(t)))));
      if (!choice) return null;
    }
    if (isSelect) {
      const option = Array.from(field.options).find((o) => normalize(o.textContent) === normalize(choice));
      if (!option) return null;
      field.value = option.value;
      field.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
      return choice;
    }
    dismissOpenCombobox(field);
    await new Promise((resolve) => setTimeout(resolve, 250));
    const filled =
      (await fillCustomCombobox(field, choice, fieldLabel)) ||
      (await fillCustomCombobox(field, choice, fieldLabel, searchPrefixFor(choice))) ||
      (await pickComboboxOptionDirect(field, choice));
    return filled ? choice : null;
  }

  // Structured boxes tried under each signature — see the skip check in
  // fillStructuredSection.
  const structuredSignatureBoxes = new Map();
  async function fillStructuredSection(container, matchers, entryData) {
    if (!container || !entryData) return;
    // Confirmed real, serious bug via actual logs (Johns Hopkins APL's
    // iCIMS form): findSectionContainer's own validation
    // (isPlausibleSectionContainer) counts fields in this exact container
    // via deepQueryAll and correctly found 15/18/29 real fields — proof
    // the container itself is right — but this line used a plain
    // container.querySelectorAll, which found ZERO for the very same
    // container reference. Every education/experience field on this
    // site sat unreachable behind that gap: the loop below had nothing to
    // iterate, so no structured field (Degree type, Major, company,
    // dates, ...) was ever even attempted, regardless of how correct the
    // per-field fill logic was. deepQueryAll is what the container was
    // already validated against, so using it here too is what actually
    // keeps discovery and filling consistent.
    const fields = deepQueryAll(container, "input, select, textarea");
    console.log("[DsAutoapply] structured section: scanning", fields.length, "field(s) with entry data", entryData);

    for (const field of fields) {
      await fillCheckpoint();
      // placeholder sits before the final "Unlabeled field" fallback, not
    // before name/id/aria-label — those are still stronger signals when
    // present, but a field with none of them (confirmed real on Breezy:
    // Company/Title carry only a placeholder, no name/id/label at all)
    // shouldn't show as generic "Unlabeled field" in the sidebar when the
    // placeholder text is right there and already used to classify it.
    const fieldLabel = labelForField(field) || field.getAttribute("aria-label") || field.name || field.id || field.getAttribute("placeholder") || "Unlabeled field";
      // Confirmed real (Workday's "I currently work here" checkbox): a
      // checkbox's `.value` is the OPTION's value attribute ("on" by
      // default when none is set), not whether it's checked — truthy
      // regardless of check state. The plain `field.value` skip below used
      // to silently discard every checkbox in a structured section before
      // it ever reached the dedicated checkbox-handling block right after
      // it, making that block permanently unreachable for any checkbox
      // with a non-empty default value (i.e. nearly all of them).
      // A résumé parser's stand-in for "nothing found" ("UNSPECIFIED", "N/A",
      // "Unknown" — confirmed real, SAP SuccessFactors' Company Name after
      // the résumé upload) counts as empty here, so the saved value goes in.
      const parserPlaceholder = /^(unspecified|unknown|n a|not applicable|no selection)$/.test(normalize(field.value || ""));
      if (field.disabled || field.type === "hidden" || (field.type !== "checkbox" && field.value && !parserPlaceholder)) continue;
      const signature = fieldSignature(field);
      // Confirmed real (Workable): every entry's date box is the same
      // <input name="start_date" placeholder="MM/YYYY"> with no id, so the
      // Education one (no dates saved) made the Experience one look
      // "already attempted" and it was silently skipped. A DIFFERENT box
      // that's still on the page gets its own turn; the same box, or a
      // re-rendered copy of a box already tried, is still skipped.
      const sameSignatureBoxes = structuredSignatureBoxes.get(signature);
      if (attemptedSignatures.has(signature)) {
        const anotherLiveBox = sameSignatureBoxes && !sameSignatureBoxes.has(field) && [...sameSignatureBoxes].some((box) => box.isConnected);
        if (!anotherLiveBox) continue;
      }
      if (sameSignatureBoxes) sameSignatureBoxes.add(field);
      else structuredSignatureBoxes.set(signature, new Set([field]));

      if (field.type === "checkbox") {
        if (field.checked) continue;
        const label = normalize(labelForField(field) || field.getAttribute("aria-label") || "");
        if (entryData.current && CURRENT_POSITION_PATTERNS.some((p) => matchesWholeWord(label, p))) {
          attemptedSignatures.add(signature);
          setNativeChecked(field);
          recordResult("filled", fieldLabel, "Checked (current position)");
        }
        continue;
      }

      const key = classifyStructured(field, matchers);
      // The job this dropdown's own block names (SAP stacks several jobs in
      // one container) — the scanned entry only when no Company box is
      // found nearby; a block naming no saved job ("UNSPECIFIED") gets
      // nothing that depends on the job.
      let extraTarget = null;
      if (!key && entryData?.company && (field.tagName === "SELECT" || isComboboxField(field))) {
        const blockEntry = entryForBlock(field, "experience", profile?.experience || []);
        extraTarget = experienceDropdownTarget(fieldLabel, blockEntry === undefined ? entryData : blockEntry);
      }
      if (extraTarget) {
        attemptedSignatures.add(signature);
        const picked = await fillExperienceDropdown(field, fieldLabel, extraTarget);
        console.log("[DsAutoapply] job-entry dropdown:", fieldLabel, "-> target", extraTarget.value, "-> picked", picked);
        recordResult(picked ? "filled" : "skipped", fieldLabel, picked ? `${picked}${extraTarget.ai ? " (picked from the options for this job)" : " (from this job's location)"}` : `Couldn't find an option for "${extraTarget.value}" — please choose directly`);
        continue;
      }
      if (!key) {
        console.log("[DsAutoapply] structured field not recognized:", fieldLabel);
        recordResult("skipped", fieldLabel, "Not recognized as a known field");
        continue;
      }
      // Leave a still-current entry's end date alone rather than guessing.
      if (key === "endDate" && entryData.current) continue;

      // entryData has no literal "isCurrentJob" property — the underlying
      // data is the plain boolean entryData.current, answered as an
      // explicit Yes/No either way (unlike every other key here, where no
      // data on file means leaving the field alone, "No" for a past
      // position is a real, known answer worth filling in, not a guess).
      const value = key === "isCurrentJob" ? (entryData.current ? "Yes" : "No") : entryData[key];
      if (value === undefined || value === null || value === "") {
        console.log("[DsAutoapply] structured field recognized as", key, "but no data for it:", fieldLabel);
        recordResult("skipped", fieldLabel, `Recognized as "${key}" but no data on file`);
        // Confirmed real bug (Workday): a job entry's own empty Location
        // field, left unmarked here, was still untouched by the time the
        // generic top-level per-field loop ran afterward — which has its
        // OWN much looser bare "location" FIELD_MATCHER, mapped to
        // profile.address (the candidate's HOME address, a completely
        // different field meant for the page-level "Your Address"
        // question). The generic loop happily "recognized" and filled it
        // with the wrong value. Once classifyStructured has claimed a
        // field for this structured key, the generic loop must never get
        // a second, wrongly-scoped shot at it — whether or not there was
        // real data to fill it with.
        attemptedSignatures.add(signature);
        continue;
      }

      // Marked attempted on failure too, same reasoning as the no-data
      // branch above — a fill attempt that failed to stick is still a
      // structured-section field, and must never fall through to the
      // generic top-level scan's differently-scoped (and often wrong)
      // matcher for the same-sounding label.
      attemptedSignatures.add(signature);
      if (await fillStructuredField(field, value, fieldLabel, key, entryData?.field)) {
        const filledShown = (key === "startDate" || key === "endDate") && isDateShapedField(field) ? field.value || String(value) : String(value);
        recordResult("filled", fieldLabel, filledShown);
        console.log("[DsAutoapply] structured field filled:", key, "=", value, "->", fieldLabel);
      } else {
        // A date shows as the box's own format ("01/2021"), not the saved
        // "2021-01-01T00:00:00.000Z" — that read as if the raw value had
        // been typed in.
        const shownValue = (key === "startDate" || key === "endDate") && isDateShapedField(field) ? formatDateForField(field, value) || value : value;
        recordResult("skipped", fieldLabel, `Couldn't fill with "${shownValue}" — please enter it directly`);
        console.log("[DsAutoapply] structured field fill failed:", key, "=", value, "->", fieldLabel);
      }
    }

    await fillStructuredComboboxes(container, matchers, entryData);
  }

  // Some ATS forms (Workday included) render zero entry fields for Work
  // Experience — only an "Add" button — until it's clicked once. Clicked at
  // most once, scoped to inside this section's own container so it can
  // never hit an unrelated "Add" button elsewhere on the page.
  async function revealFirstEntryIfNeeded(container) {
    if (!container) return;
    const hasFields = container.querySelector("input:not([type=hidden]), select, textarea");
    if (hasFields) return;

    const addButton = Array.from(container.querySelectorAll("button, a, [role='button']")).find((el) =>
      /\badd\b/i.test((el.textContent || "").trim())
    );
    if (!addButton) {
      console.log("[DsAutoapply] revealFirstEntryIfNeeded: no 'Add' button found inside the matched section container — it may live outside it", container);
      return;
    }

    addButton.click();

    // Poll rather than a single fixed wait — confirmed necessary: the
    // Websites section took longer than the old fixed 300ms to actually
    // render its revealed field, silently leaving that entry's fill pass
    // with zero fields to work with (logged as "scanning 0 field(s)").
    // Other sections render faster, so this exits as soon as fields show
    // up rather than always waiting the full 2s.
    let revealed = false;
    for (let attempt = 0; attempt < 20; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      if (container.querySelector("input:not([type=hidden]), select, textarea")) {
        revealed = true;
        break;
      }
    }
    if (!revealed) {
      console.log("[DsAutoapply] revealFirstEntryIfNeeded: clicked 'Add' but no fields appeared within 2s", container);
    }
  }

  // Fills every entry in a profile array (education/experience), clicking
  // an "Add"/"Add Another" button — scoped to this section's own container —
  // once per additional entry beyond the first. Self-limiting: only clicks
  // as many times as there are real entries to fill, and stops (rather than
  // guessing) the moment no such button can be found.
  //
  // Each entry's fill is scoped to its own numbered sub-panel when the site
  // nests entries that way (confirmed on Workday: a role="group" per entry,
  // direct children of the section) — confirmed necessary: without this,
  // a still-empty field from an EARLIER entry (its fill having failed) gets
  // reprocessed with a LATER entry's data on the next pass, since scanning
  // the whole section container can't otherwise tell which entry a field
  // belongs to. Falls back to the whole container if the site doesn't nest
  // entries this way.
  function getRepeatedEntryContainers(container) {
    let entryContainers = Array.from(container.querySelectorAll(':scope > [role="group"]'));
    if (entryContainers.length === 0) {
      // iCIMS's own repeated-entry convention (confirmed real via actual
      // HTML, Johns Hopkins APL): each entry is a
      // <div class="iCIMS_CollectionContainer CandProfileFields.Education-
      // N-Container">, no [role="group"] and no <li> at all. Checked before
      // the generic <li> fallback below since it's a specific, reliable
      // signal wherever it applies.
      entryContainers = Array.from(container.querySelectorAll('[class*="iCIMS_CollectionContainer"]'));
    }
    if (entryContainers.length === 0) {
      // SAP SuccessFactors: each job/school is its own
      // ".rcmSectionComponent" block inside the section (confirmed real,
      // Seagate — idea from studying how another autofill tool walks SAP's
      // entries). Without this every entry's fields were treated as one.
      entryContainers = Array.from(container.querySelectorAll(".rcmSectionComponent"));
    }
    if (entryContainers.length === 0) {
      // Breezy-style repeated entries: <ul><li ng-repeat="...">...</li></ul>,
      // no [role="group"] wrapper at all. Falling through to the shared
      // container for every entry index re-scanned ALL entries built so
      // far on every subsequent entry's fill pass — confirmed real:
      // Education's scanned field count grew from 11 to 16 between entry
      // 1 and entry 2, because entry 2's pass re-scanned entry 1's still-
      // unfilled fields against entry 2's data too. A <li> is this site's
      // real per-entry boundary, same role [role="group"] plays elsewhere.
      //
      // Confirmed real, serious bug (Johns Hopkins APL's iCIMS form): a
      // bare "li" selector with no further qualification ALSO matches
      // every role="option" <li> inside any custom dropdown's results list
      // anywhere within this container (School/Degree/Major's own
      // "— Make a Selection —"/"Other, Not Listed" items, etc.) — a
      // section with several such dropdowns produced dozens of these (61,
      // then 122 across reruns as more options loaded), and the first TWO
      // got treated as "the 2 real education entries": tiny, fieldless
      // <li>s that made every subsequent structured-field scan find 0
      // fields no matter how correct the actual fill logic was.
      // role="option" is never a legitimate repeated-entry boundary on any
      // site this file supports, so excluding it is always safe.
      entryContainers = Array.from(container.querySelectorAll("li")).filter((li) => li.getAttribute("role") !== "option");
    }
    // Confirmed real via actual HTML (Johns Hopkins APL's iCIMS form):
    // clicking "Add" to reveal a new entry inserted its DOM node BEFORE an
    // existing later entry instead of appending it at the very end — the
    // entry the page itself displays as "Work Experience (3)" sat, in raw
    // DOM/query order, ahead of the one displayed as "Work Experience
    // (2)". Relying on query order alone silently swapped which
    // candidate's data landed where (T-Mobile's data went into the box
    // labeled "(2)", Commerce Bank's into the box labeled "(3)"). iCIMS's
    // own data-index attribute (present on every field row within an
    // entry, and what the "(N)" legend text is itself built from) is
    // reliable, so sorting by it corrects for DOM order not matching
    // display order. Only reorders when EVERY entry has one, so sites
    // without this attribute keep their original (already-correct) order.
    // Confirmed real via actual console output: a nested [data-index]
    // element isn't reliably found on every entry (one real run returned
    // NaN for every entry, silently falling back to raw — wrong — DOM
    // order with no indication anything had failed). Each entry's own
    // <legend> directly contains its visible "(N)" label ("Work
    // Experience (2)", "Education - For dual majors... (1)") — the exact
    // text already shown on the page — so reading N from there is tied to
    // something guaranteed to exist and visibly correct, rather than an
    // internal attribute on some arbitrary descendant.
    const withIndex = entryContainers.map((el) => {
      const legendText = el.querySelector("legend")?.textContent || "";
      const match = legendText.match(/\((\d+)\)/);
      return { el, index: match ? Number(match[1]) : NaN };
    });
    if (withIndex.some((e) => !Number.isNaN(e.index))) {
      // NaN entries (no parseable "(N)" found) sort to the end rather than
      // aborting the whole reorder — partial, correct-where-possible
      // ordering beats an all-or-nothing fallback to raw DOM order.
      withIndex.sort((a, b) => {
        if (Number.isNaN(a.index)) return 1;
        if (Number.isNaN(b.index)) return -1;
        return a.index - b.index;
      });
      entryContainers = withIndex.map((e) => e.el);
    }
    return entryContainers;
  }

  async function fillRepeatedEntries(container, matchers, entries, sectionLabel) {
    if (!container || !entries?.length) return;

    // Confirmed real, serious bug: this used to click "Add" unconditionally
    // on every single call, with no check for how many entry slots already
    // existed. A form that reveals new fields between fill passes (RTX/
    // Phenom's "New fields detected — click Fill again") got re-run more
    // than once, and each run clicked "Add" again on top of what a
    // PREVIOUS run had already built — 3 real experiences became 5
    // duplicate slots, 2 educations became 3. Once the slot count drifted
    // from the real entry count, entries[i] no longer lined up with the
    // right entryContainers[i], so one entry's data (e.g. Field of Study)
    // landed in a completely different entry's slot — and since an
    // already-filled field is never revisited, there was no way for a
    // later run to self-correct it.
    //
    // Confirmed real, serious bug (Johns Hopkins APL's iCIMS form): every
    // needed "Add" click now happens FIRST, before any entry's data is
    // filled — previously they were interleaved (fill entry 1, fill entry
    // 2, click Add for entry 3, fill entry 3), and clicking "Add" can
    // trigger the site's own JS to re-render the WHOLE repeated section,
    // not just append the new slot. An earlier entry's already-clicked
    // custom-dropdown selection ("Is this your current job?") got silently
    // reverted by a LATER entry's Add-triggered re-render — the fill
    // itself succeeded and was correctly recorded in the moment, but nothing
    // was left to notice the subsequent rebuild undoing it, since the
    // fields it wiped were never revisited by a later iteration. Revealing
    // every slot up front means all of that DOM churn happens before any
    // filling starts.
    let entryContainers = getRepeatedEntryContainers(container);
    // Confirmed real, serious bug: this loop has no bound of its own other
    // than "until enough slots exist" — if a click doesn't actually grow
    // entryContainers (e.g. Johns Hopkins APL's iCIMS form CSP-blocks the
    // "Add" link's javascript: href navigation, and whatever else its
    // onclick was supposed to do doesn't reliably fire either), the
    // condition can never become true and this hangs forever, silently
    // blocking every await'd call after it — including the generic field
    // loop (Name, Resume, ...) that runs later in the same fill pass,
    // which is why NOTHING past this point ever got touched. Capping
    // attempts at entries.length (the same implicit bound the previous,
    // per-index version of this loop always had) guarantees this can
    // never run away — a genuinely broken "Add" control still gets caught
    // by the "no more slots growing" case below and reported, instead of
    // hanging the whole fill.
    for (let attempt = 0; entryContainers.length < entries.length && attempt < entries.length; attempt++) {
      // Same broader selector as revealFirstEntryIfNeeded — an "Add"
      // control is just as often an <a>/[role='button'] as a real
      // <button> (confirmed real on Breezy: "Add Education"/"Add
      // Position" are both plain <a> links), and this search was missing
      // that, silently stopping after the first entry on any such site.
      //
      // Confirmed real, serious bug via actual HTML (Johns Hopkins APL's
      // iCIMS form): once a repeated section already has entries, EACH
      // entry carries its OWN "Add More" control — older ones get hidden
      // (a NoDisplay-style class) once superseded by a newer entry, but
      // stay in the DOM rather than being removed. Unlike
      // revealFirstEntryIfNeeded (only ever called with ZERO existing
      // entries, where no stale button can exist yet), this loop runs
      // with entries already present, so an unfiltered .find() picks up
      // the FIRST matching "Add" text in document order — an old,
      // hidden, no-longer-live button belonging to an earlier entry —
      // instead of the current last entry's own live one. Filtering to
      // visible elements only avoids clicking a stale control.
      const addButton = Array.from(container.querySelectorAll("button, a, [role='button']")).find(
        (el) => /\badd\b/i.test((el.textContent || "").trim()) && isVisible(el)
      );
      if (!addButton) {
        console.log(`[DsAutoapply] ${sectionLabel}: no 'Add' button found for entry ${entryContainers.length + 1} of ${entries.length} — stopping`);
        break;
      }
      const countBeforeClick = entryContainers.length;
      addButton.click();
      await new Promise((resolve) => setTimeout(resolve, 400));
      entryContainers = getRepeatedEntryContainers(container);
      if (entryContainers.length === countBeforeClick) {
        console.log(`[DsAutoapply] ${sectionLabel}: clicking 'Add' didn't reveal a new entry (still ${entryContainers.length}) — stopping`);
        break;
      }
    }

    for (let i = 0; i < entries.length; i++) {
      await fillCheckpoint();
      const entryContainer = entryContainers[i] || container;
      await fillStructuredSection(entryContainer, matchers, entries[i]);
    }
  }

  async function fillEducationAndExperience() {
    console.log("[DsAutoapply] education entries:", profile?.education?.length || 0, "experience entries:", profile?.experience?.length || 0);

    if (profile?.education?.length && dayforceSectionHasSavedCards("education")) {
      console.log("[DsAutoapply] Dayforce: education entries already saved by the résumé import — not adding more");
    } else if (profile?.education?.length) {
      const container = findSectionContainer("education");
      console.log("[DsAutoapply] education section container found?", !!container, container);
      await revealFirstEntryIfNeeded(container);
      await fillRepeatedEntries(container, EDUCATION_FIELD_MATCHERS, profile.education, "education");
    }
    if (profile?.experience?.length && dayforceSectionHasSavedCards("experience")) {
      console.log("[DsAutoapply] Dayforce: job entries already saved by the résumé import — not adding more");
    } else if (profile?.experience?.length) {
      const container = findSectionContainer("experience");
      console.log("[DsAutoapply] experience section container found?", !!container, container);
      await revealFirstEntryIfNeeded(container);
      await fillRepeatedEntries(container, EXPERIENCE_FIELD_MATCHERS, profile.experience, "experience");
    }
  }

  async function fillCertifications() {
    if (!profile?.certifications?.length) return;
    const container = findSectionContainer("certifications");
    console.log("[DsAutoapply] certifications section container found?", !!container, container);
    await revealFirstEntryIfNeeded(container);
    await fillRepeatedEntries(container, CERTIFICATION_FIELD_MATCHERS, profile.certifications, "certifications");
  }

  async function fillLanguages() {
    if (!profile?.languages?.length) return;
    const container = findSectionContainer("languages");
    console.log("[DsAutoapply] languages section container found?", !!container, container);
    await revealFirstEntryIfNeeded(container);
    const entries = profile.languages.map((l) => ({
      language: l.language,
      proficiency: languageProficiencyText(l.proficiency),
    }));
    await fillRepeatedEntries(container, LANGUAGE_FIELD_MATCHERS, entries, "languages");
  }

  async function fillWebsites() {
    // Populated by adaptCandidateProfile() from linkedinUrl/githubUrl/
    // portfolioUrl — our flat Candidate schema has no websites array.
    const websites = profile?.websites || [];
    if (!websites.length) return;
    const container = findSectionContainer("websites");
    console.log("[DsAutoapply] websites section container found?", !!container, container);
    await revealFirstEntryIfNeeded(container);
    const entries = websites.map((url) => ({ url }));
    await fillRepeatedEntries(container, WEBSITE_FIELD_MATCHERS, entries, "websites");
  }

  const attemptedRadioGroups = new Set();

  // Same classification-queue idea as maybeQueueFieldForClassification, for
  // radio-button groups whose question text didn't match RADIO_MATCHERS.
  function maybeQueueRadioGroupForClassification(name, radios, rawQuestionText) {
    if (queuedRadioGroupNames.has(name)) return;
    const label = (rawQuestionText || "").trim();
    if (label.length < 10 || label.length > MAX_QUESTION_LABEL_LENGTH) return;

    queuedRadioGroupNames.add(name);
    const options = radios.map((r) => (labelForField(r) || r.value || "").trim()).filter(Boolean);
    pendingClassificationItems.push({
      kind: "radioGroup",
      radios,
      questionText: label,
      fieldType: "radio",
      options,
    });
  }

  // Confirmed real (Mattel/SmartRecruiters): the site pre-builds Experience
  // entries from the parsed resume (Title/Company/Description filled) but
  // leaves the required From/To date pickers empty, and our structured
  // section scanner never finds this layout at all. For every visible,
  // empty From/To date box: find its entry (the nearest ancestor that also
  // holds a Title and a Company input), match that entry to the profile's
  // experience by company (then title), and type the real dates — or tick
  // "I currently work here" instead of an end date for a current job.
  // Entries collapsed to a summary card have no date boxes rendered; once
  // opened for editing, the mutation observer's rescan picks them up.
  // Never clicks the entry's own Save — that stays with the user.
  const EXPERIENCE_DATE_LABEL = /^(from|to|start date|end date|start|end)\*?$/i;
  const CURRENT_JOB_LABEL = /currently work|currently working|current (job|position|role|employer)|still work|present(ly)? employed/i;

  function inputLabelText(input) {
    return (input.getAttribute("aria-label") || labelForField(input) || "").trim();
  }

  function experienceEntryFor(dateInput) {
    let node = composedParent(dateInput);
    for (let i = 0; i < 12 && node; i++) {
      const inputs = [...deepQueryAll(node, "input"), ...(node.shadowRoot ? deepQueryAll(node.shadowRoot, "input") : [])];
      const title = inputs.find((inp) => /^(job )?title\*?$/i.test(inputLabelText(inp)));
      const company = inputs.find((inp) => /^company( name)?\*?$/i.test(inputLabelText(inp)));
      if (title && company) return { container: node, title: title.value || "", company: company.value || "" };
      node = composedParent(node);
    }
    return null;
  }

  function matchProfileExperience(title, company) {
    const exps = profile?.experience || [];
    const c = normalize(company);
    const t = normalize(title);
    // Key-word overlap, not just containment — the site's parsed entry and
    // the profile often name the same employer differently ("FORD MOTORS"
    // vs "Ford Motor Company"). Filler words (inc, company, motors, ...)
    // never count on their own, so unrelated employers still don't match.
    const LINKING_WORDS = new Set(["of", "for", "at", "in", "on", "de", "la", "motor"]);
    const keyWords = (s) => normalize(s).split(" ").filter((w) => w.length >= 2 && !COMPANY_FILLER_WORDS.has(w) && !LINKING_WORDS.has(w));
    const companyMatches = (e) => {
      const ec = normalize(e.company);
      if (!c || !ec) return false;
      if (ec === c || ec.includes(c) || c.includes(ec)) return true;
      const entryWords = new Set(keyWords(company));
      return keyWords(e.company).some((w) => entryWords.has(w));
    };
    const titleMatches = (e) => {
      const et = normalize(e.title);
      return t && et && (et === t || et.includes(t) || t.includes(et));
    };
    return (
      exps.find((e) => companyMatches(e) && titleMatches(e)) ||
      exps.find(companyMatches) ||
      (c ? null : exps.find(titleMatches)) ||
      null
    );
  }

  // SAP SuccessFactors date fields — confirmed real (Seagate, actual HTML):
  // "Start Date"/"End Date" are <ui5-date-picker-xweb-calendar-widget
  // accessible-name="Start Date" format-pattern="MM/dd/yyyy"> web
  // components whose real text box lives in a nested shadow root, so the
  // input/select/textarea scans never saw them. Tested live: setting the
  // component's own value plus change/input events shows the date. Each
  // picker takes its entry's date (Education/Experience, in entry order),
  // formatted to the picker's own pattern; a current job's End Date is left
  // empty, like everywhere else.
  const filledUi5DatePickers = new WeakSet();
  function formatForPattern(iso, pattern) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return null;
    const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
    const dd = String(d.getUTCDate()).padStart(2, "0");
    const yyyy = String(d.getUTCFullYear());
    const p = (pattern || "MM/dd/yyyy").replace(/y+/i, "yyyy").replace(/M+/, "MM").replace(/d+/, "dd");
    return p.replace("yyyy", yyyy).replace("MM", mm).replace("dd", dd);
  }
  // The saved job/school an element's own entry block names: walk up to the
  // nearest ancestor holding exactly ONE Company Name / School box and match
  // its shown value against the saved entries. Returns the entry, null when
  // the block's name matches no saved entry (or is empty), or undefined when
  // no name box was found at all (caller decides the fallback).
  const ENTRY_NAME_FIELD = { experience: /\b(company|employer)\b/, education: /\b(school|university|college|institution)\b/ };
  const ENTRY_NAME_KEY = { experience: "company", education: "institution" };
  function entryForBlock(el, sectionKey, entries) {
    let node = el.parentElement;
    for (let depth = 0; depth < 10 && node && node !== document.body; depth++, node = node.parentElement) {
      const nameBoxes = deepQueryAll(node, "input, [role='combobox']").filter(
        (box) =>
          ENTRY_NAME_FIELD[sectionKey].test(normalize(labelForField(box) || box.getAttribute("aria-label") || box.getAttribute("title") || "")) &&
          !/\b(country|state|city|type|other)\b/.test(normalize(labelForField(box) || "")),
      );
      if (nameBoxes.length > 1) return undefined; // grew past this entry's block
      if (nameBoxes.length === 1) {
        const shown = normalize(nameBoxes[0].value || visibleText(nameBoxes[0]) || "");
        if (!shown) return null;
        return (
          entries.find((e) => {
            const saved = normalize(e[ENTRY_NAME_KEY[sectionKey]] || "");
            return saved && (shown === saved || shown.includes(saved) || saved.includes(shown));
          }) || null
        );
      }
    }
    return undefined;
  }

  // Confirmed real (ADP Workforce Now "State / Territory"): a
  // <wfn-dropdown-list> custom element, labelled only via aria-labelledby,
  // whose options are <sdf-select-item role="option"> rendered in a portal
  // (shadow DOM) and read "TX - Texas" — the generic combobox path reported
  // "Couldn't find a matching option" and the field stayed "required".
  // Extra pass, runs after the generic ones: only an EMPTY one whose label
  // asks for the state, matched by full name or code.
  const attemptedAdpDropdowns = new WeakSet();
  // Confirmed real (ADP "What is your desired salary?"): the currency
  // beside the amount is an <sdf-select-simple aria-label="Select currency
  // type"> whose options read "United States Dollar ( USD )". Always USD —
  // the user's rule (every job applied to is US-based).
  async function fillAdpCurrencyDropdowns() {
    const hosts = deepQueryAll(document, "sdf-select-simple, wfn-dropdown-list").filter((h) =>
      /currency/i.test([h.getAttribute("aria-label"), h.getAttribute("placeholder"), h.getAttribute("label-text")].join(" "))
    );
    for (const host of hosts) {
      if (attemptedAdpDropdowns.has(host) || host.getAttribute("value") || host.value) continue;
      const code = "USD";
      attemptedAdpDropdowns.add(host);
      const label = "Currency type";
      (host.shadowRoot?.querySelector("button, [role=combobox], input") || host).click();
      const codeRe = new RegExp(`\\(\\s*${code}\\s*\\)`);
      let option = null;
      for (let i = 0; i < 10 && !option; i++) {
        await new Promise((resolve) => setTimeout(resolve, 200));
        option = deepQueryAll(document, "[role=option]").find((o) => codeRe.test(o.getAttribute("aria-label") || o.textContent || ""));
      }
      if (option) {
        option.scrollIntoView?.({ block: "nearest" });
        option.click();
        await new Promise((resolve) => setTimeout(resolve, 300));
      } else {
        document.body.click();
      }
      const ok = Boolean(host.getAttribute("value") || host.value);
      console.log("[DsAutoapply] ADP currency ->", code, option ? (ok ? "(picked)" : "(clicked, didn't stick)") : "(no matching option)");
      recordResult(ok ? "filled" : "skipped", label, ok ? (option.getAttribute("aria-label") || option.textContent).trim() : `Couldn't pick ${code} — please choose it directly`);
    }
  }

  async function scanAndFillAdpDropdowns() {
    await fillAdpCurrencyDropdowns();
    const hosts = deepQueryAll(document, "wfn-dropdown-list");
    for (const host of hosts) {
      if (attemptedAdpDropdowns.has(host) || host.getAttribute("value") || host.value) continue;
      const labelId = host.getAttribute("aria-labelledby");
      const labelText = (labelId && document.getElementById(labelId)?.textContent) || host.getAttribute("label-text") || "";
      if (!/\b(state|territory|province)\b/.test(normalize(labelText))) continue;
      const stored = profile?.addressState;
      if (!stored) continue;
      attemptedAdpDropdowns.add(host);
      const code = US_STATE_NAMES[stored.trim().toUpperCase()]
        ? stored.trim().toUpperCase()
        : Object.keys(US_STATE_NAMES).find((k) => normalize(US_STATE_NAMES[k]) === normalize(stored));
      const name = normalize(code ? US_STATE_NAMES[code] : stored);
      const matches = (text) => {
        const t = normalize(text);
        return t === name || (t.endsWith(" " + name) && (!code || t.startsWith(code.toLowerCase() + " "))) || (code && t === code.toLowerCase());
      };
      const label = (labelText || "State").replace(/\s*is required\s*/i, "").replace(/\*/g, "").trim();
      (host.shadowRoot?.querySelector("button, [role=combobox], input") || host).click();
      let option = null;
      for (let i = 0; i < 10 && !option; i++) {
        await new Promise((resolve) => setTimeout(resolve, 200));
        option = deepQueryAll(document, "[role=option]").find((o) => matches(o.getAttribute("aria-label") || o.textContent || ""));
      }
      if (option) {
        option.scrollIntoView?.({ block: "nearest" });
        option.click();
        await new Promise((resolve) => setTimeout(resolve, 300));
      } else {
        document.body.click();
      }
      const ok = Boolean(host.getAttribute("value") || host.value);
      console.log("[DsAutoapply] ADP dropdown", label, "->", stored, option ? (ok ? "(picked)" : "(clicked, didn't stick)") : "(no matching option)");
      recordResult(ok ? "filled" : "skipped", label, ok ? (option.textContent || stored).trim() : `Couldn't pick "${stored}" — please choose it directly`);
    }
  }

  async function scanAndFillUi5DatePickers() {
    const all = deepQueryAll(document, "[ui5-date-picker]").filter((el) => /^ui5-date-picker/i.test(el.tagName));
    if (!all.length) return;
    // Confirmed real (Seagate, after SAP parsed the uploaded résumé): its
    // entries aren't separate role="group"/<li> blocks, so every picker in
    // the section was treated as entry 1 — each job's Start Date got the
    // first job's date ("Start date must be before End date"). Each picker
    // now belongs to the job/school named in its OWN block (the nearest
    // ancestor holding one Company Name / School box); no match -> left
    // alone rather than guessed.
    const entryForPicker = (picker, sectionKey, entries) => entryForBlock(picker, sectionKey, entries) || null;
    for (const [sectionKey, entries] of [["experience", profile?.experience || []], ["education", profile?.education || []]]) {
      if (!entries.length) continue;
      const container = findSectionContainer(sectionKey);
      if (!container) continue;
      {
        for (const picker of all.filter((p) => container.contains(p))) {
          const entry = entryForPicker(picker, sectionKey, entries);
          if (!entry) {
            if (!picker.value) console.log("[DsAutoapply] SAP date picker: no saved", sectionKey, "entry matches this block's name — left alone");
            continue;
          }
          const i = entries.indexOf(entry);
          if (filledUi5DatePickers.has(picker) || picker.value) continue;
          const name = normalize(picker.getAttribute("accessible-name") || picker.getAttribute("title") || "");
          const key = /\b(start|from|began|begin)\b/.test(name) ? "startDate" : /\b(end|to|finish|graduation|completion)\b/.test(name) ? "endDate" : null;
          if (!key) continue;
          filledUi5DatePickers.add(picker);
          if (key === "endDate" && entry.current) continue;
          const value = formatForPattern(entry[key], picker.getAttribute("format-pattern"));
          if (!value) {
            recordResult("skipped", picker.getAttribute("accessible-name") || key, `Recognized as "${key}" but no data on file`);
            continue;
          }
          picker.value = value;
          picker.dispatchEvent(new CustomEvent("change", { bubbles: true, composed: true, detail: { value, valid: true } }));
          picker.dispatchEvent(new CustomEvent("input", { bubbles: true, composed: true, detail: { value } }));
          await new Promise((resolve) => setTimeout(resolve, 200));
          const ok = picker.value === value;
          console.log("[DsAutoapply] SAP date picker", sectionKey, i + 1, key, "->", value, ok ? "(set)" : "(didn't stick)");
          recordResult(ok ? "filled" : "skipped", picker.getAttribute("accessible-name") || key, ok ? value : `Couldn't set "${value}" — please pick the date directly`);
        }
      }
    }
  }

  async function scanAndFillExperienceDatePickers(root) {
    const dateInputs = deepQueryAll(root, "input").filter((inp) => {
      if (!isVisible(inp) || (inp.value || "").trim()) return false;
      if (!EXPERIENCE_DATE_LABEL.test(inputLabelText(inp))) return false;
      const looksLikeDate =
        inp.type === "date" || inp.type === "month" ||
        inp.getAttribute("aria-haspopup") === "grid" ||
        /date/i.test(inp.className || "") ||
        /date|mm|yyyy/i.test(inp.getAttribute("placeholder") || "");
      return looksLikeDate;
    });

    for (const input of dateInputs) {
      await fillCheckpoint();
      const signature = fieldSignature(input);
      if (attemptedSignatures.has(signature)) continue;
      attemptedSignatures.add(signature);

      const entry = experienceEntryFor(input);
      const label = inputLabelText(input);
      if (!entry) continue; // not inside an experience entry — leave it
      const exp = matchProfileExperience(entry.title, entry.company);
      const resultLabel = `${label} (${entry.title || entry.company || "experience entry"})`;
      if (!exp) {
        recordResult("skipped", resultLabel, `No matching job in the profile for "${entry.title}" at "${entry.company}" — please set the date directly`);
        continue;
      }

      const isStart = /^(from|start)/i.test(label);
      if (!isStart && exp.current) {
        const box = [...deepQueryAll(entry.container, 'input[type="checkbox"], [role="checkbox"]')].find((b) =>
          CURRENT_JOB_LABEL.test(inputLabelText(b) || b.textContent || ""),
        );
        if (box && !(box.checked || box.getAttribute("aria-checked") === "true")) box.click();
        recordResult(box ? "filled" : "skipped", resultLabel, box ? "Current job — ticked \"I currently work here\"" : "Current job, but no \"I currently work here\" box found — please set it directly");
        continue;
      }

      const iso = isStart ? exp.startDate : exp.endDate;
      if (!iso) {
        recordResult("skipped", resultLabel, `No ${isStart ? "start" : "end"} date stored for this job — please set it directly`);
        continue;
      }
      // Confirmed real (Workable, third job): a date the month popup had
      // left empty was typed here instead, and Workable's mask turned
      // "01/2021" into "01/2026". There it goes through fillDateField
      // (month popup first, never a guessed year) like the main pass.
      if (/(^|\.)workable\.com$/.test(location.hostname)) {
        const formatted = formatDateForField(input, iso);
        const ok = formatted ? await fillDateField(input, formatted) : false;
        recordResult(ok ? "filled" : "skipped", resultLabel, ok ? input.value : `Couldn't pick "${formatted || iso}" — please set it directly`);
        continue;
      }
      const stuck = await typeDateWithFormatFallback(input, iso);
      recordResult(stuck ? "filled" : "skipped", resultLabel, stuck ? `${stuck} — click Save on the entry` : "The site didn't accept the date — please set it directly");
    }
  }

  async function scanAndFillRadioGroups(root) {
    const groups = collectRadioGroups(root);
    if (groups.size === 0) return;

    for (const [name, groupRadios] of groups) {
      await fillCheckpoint();
      if (attemptedRadioGroups.has(name)) continue;
      // Already answered (by the page itself or the user) — leave it alone.
      if (groupRadios.some(isRadioChecked)) continue;

      const rawQuestionText = groupQuestionText(groupRadios);
      if (rawQuestionText.length > MAX_QUESTION_LABEL_LENGTH) {
        attemptedRadioGroups.add(name);
        continue;
      }
      const questionText = normalize(rawQuestionText);

      if (isGenderIdentityQuestion(questionText)) {
        attemptedRadioGroups.add(name);
        const optionTexts = groupRadios.map((r) => (labelForField(r) || r.value || "").trim()).filter(Boolean);
        const suggestion = await resolveOptionMatch(rawQuestionText, profile?.gender, optionTexts, bestGenderOptionText(optionTexts));
        if (suggestion) {
          renderStoredValueSuggestion(rawQuestionText, suggestion, () => {
            const target = groupRadios.find((r) => (labelForField(r) || r.value || "").trim() === suggestion);
            if (target) {
              setNativeChecked(target);
              recordResult("filled", rawQuestionText, `${suggestion} (from your profile, reviewed)`);
            }
          });
          recordResult("skipped", rawQuestionText, "Suggested from your profile — review above and click Insert");
        } else {
          recordResult("skipped", rawQuestionText, "Gender identity question — no matching option found for your stored profile value, please answer directly");
        }
        continue;
      }

      // Also by its OPTIONS — confirmed real (Ford: the disability radios are
      // under "Please check one of the boxes below:", only the options say
      // "disability").
      const radioOptionTexts = groupRadios.map((r) => (labelForField(r) || r.value || "").trim()).filter(Boolean);
      const optionsAboutDisability = radioOptionTexts.some((t) => /\bdisabilit(y|ies)\b/.test(normalize(t)));
      if (isDisabilityQuestion(questionText) || optionsAboutDisability) {
        attemptedRadioGroups.add(name);
        const optionTexts = radioOptionTexts;
        const suggestion = bestDisabilityOptionText(optionTexts) || (await resolveOptionMatch(rawQuestionText, eeoDisabilityText(), optionTexts, null));
        const label = rawQuestionText && !/^please check one/i.test(rawQuestionText) ? rawQuestionText : "Disability status";
        if (suggestion) {
          // Filled directly with the saved answer or the user's default (No).
          const target = groupRadios.find((r) => (labelForField(r) || r.value || "").trim() === suggestion);
          if (target) {
            setNativeChecked(target);
            recordResult("filled", label, `${suggestion} (from the candidate's EEO profile)`);
          }
        } else {
          recordResult("skipped", rawQuestionText, "Voluntary demographic question — no disability status set in the candidate's EEO profile, please answer directly");
        }
        continue;
      }

      if (isSensitiveSelfIdQuestion(questionText)) {
        attemptedRadioGroups.add(name);
        const label = rawQuestionText || "Demographic question";
        const stored = sensitiveSelfIdSingleValue(questionText);
        const isRace = isRaceOnlyQuestion(questionText);
        const optionTexts = stored || isRace ? groupRadios.map((r) => (labelForField(r) || r.value || "").trim()).filter(Boolean) : [];
        const normStored = stored ? normalize(stored) : "";
        const quickMatch = stored
          ? quickOptionMatch(optionTexts, normStored)
          : null;
        // Race: the fixed rule in pickRaceOptionText, never the AI. Veteran:
        // bestVeteranOptionText ("No" -> "Not a Protected Veteran").
        const isVeteran = isVeteranQuestion(questionText);
        const matchedOption = isRace
          ? pickRaceOptionText(optionTexts)
          : (isVeteran && bestVeteranOptionText(optionTexts)) || (await resolveOptionMatch(label, stored, optionTexts, quickMatch));
        if (matchedOption) {
          const insertOption = () => {
            const target = groupRadios.find((r) => (labelForField(r) || r.value || "").trim() === matchedOption);
            if (target) {
              setNativeChecked(target);
              recordResult("filled", label, `${matchedOption} (from the candidate's EEO profile, reviewed)`);
            }
          };
          if (isRaceOrEthnicityQuestion(questionText) || isVeteran) {
            insertOption();
          } else {
            renderStoredValueSuggestion(label, matchedOption, insertOption);
            recordResult("skipped", label, "Suggested from the candidate's EEO profile — review above and click Insert");
          }
        } else {
          recordResult("skipped", label, "Voluntary demographic question — left for you to answer directly");
        }
        continue;
      }

      // "How did you hear about Cintal?" as radios (confirmed real,
      // Rippling) — the same Careers/LinkedIn rule the select, combobox and
      // text paths already apply; without it this went to the AI, which
      // can't answer it from a resume.
      if (isReferralSourceQuestion(questionText)) {
        const optionTexts = groupRadios.map((r) => (labelForField(r) || r.value || "").trim()).filter(Boolean);
        const choice = pickReferralSourceOption(optionTexts);
        const target = choice ? groupRadios.find((r) => (labelForField(r) || r.value || "").trim() === choice) : null;
        attemptedRadioGroups.add(name);
        if (target) {
          setNativeChecked(target);
          recordResult("filled", rawQuestionText, choice);
        } else {
          recordResult("skipped", rawQuestionText, "No Careers or LinkedIn option offered — please choose directly");
        }
        continue;
      }

      const matcher = matchRadioQuestion(questionText);
      if (!matcher) {
        maybeQueueRadioGroupForClassification(name, groupRadios, rawQuestionText);
        continue; // Not a question we recognize — leave for the AI classification fallback or the user.
      }

      const answer = radioAnswerForKey(matcher.key, questionText);
      if (answer === null) {
        recordResult("skipped", rawQuestionText || matcher.key, "Recognized, but no stored preference set yet");
        continue; // Recognized, but no stored preference to answer with yet.
      }

      const wantedText = answer ? "yes" : "no";
      const target = groupRadios.find((r) => {
        const label = normalize(labelForField(r) || r.value || "");
        return label === wantedText || label.startsWith(wantedText);
      });

      attemptedRadioGroups.add(name);
      if (target) {
        setNativeChecked(target);
        recordResult("filled", rawQuestionText || matcher.key, wantedText === "yes" ? "Yes" : "No");
      } else {
        recordResult("skipped", rawQuestionText || matcher.key, "Couldn't find a matching Yes/No option");
      }
    }
  }

  // Same screening questions RADIO_MATCHERS already recognizes (work
  // authorization, relocation, worked-here-before, etc.), but rendered as a
  // standalone "Select One" combobox button (aria-haspopup="listbox")
  // instead of native <input type="radio"> elements — confirmed real:
  // "Are you willing to relocate if required by the position?" showed up
  // this way and scanAndFillRadioGroups (native-radio-only) never even saw
  // it. Scans the WHOLE page, not scoped to Education/Experience like
  // fillStructuredComboboxes — these are standalone application-level
  // questions, not part of any repeated entry.
  async function scanAndFillGenericComboboxes(root) {
    // Confirmed real: Darwinbox's "Choices.js"-style combobox isn't a
    // <button> at all — it's a <div role="combobox" aria-haspopup="true">
    // inside a shadow root — so the selector also matches any
    // role="combobox" element generically, not just Workday's button
    // shape.
    // Confirmed real (BambooHR's Fabric UI widget — Gender/Ethnicity/
    // Disability/State/Country all use it): the button uses the bare,
    // older-spec aria-haspopup="true" instead of "listbox", and carries no
    // role="combobox" either — invisible to both patterns above. Its class
    // name (fab-SelectToggle) is the only reliable signal, since its paired
    // real <select> is an aria-hidden decoy with zero options (see
    // fillField's early skip for aria-hidden selects).
    // Confirmed real (Wellfound's "Years of experience" — an older
    // react-select version): no role/aria-haspopup at all, same gap
    // isComboboxField documents — its internally-generated
    // "react-select-<id>-input" id format is what's actually reliable here.
    const buttons = deepQueryAll(
      root,
      'button[aria-haspopup="listbox"], [role="combobox"], button.fab-SelectToggle[aria-haspopup], input[id^="react-select-"][id$="-input"]',
    );
    console.log("[DsAutoapply] generic comboboxes: found", buttons.length, "button(s) on this page");

    let sawDetached = false;
    for (const button of buttons) {
      await fillCheckpoint();
      // Confirmed real (an Oracle Recruiting form): picking the ZIP made the
      // page rebuild City/State/County mid-loop — the stored triggers went
      // DETACHED and their fills silently did nothing. Skip them (not marked
      // attempted) and rescan the fresh ones afterwards.
      if (!button.isConnected) {
        sawDetached = true;
        continue;
      }
      const fieldLabel = labelForField(button) || button.getAttribute("aria-label") || button.name || button.id || "Unlabeled field";

      // Confirmed real (Ashby's RevenueCat GDPR consent checkbox): its real
      // label ("I acknowledge the GDPR Candidate Privacy Notice") shares a
      // container with the entire multi-thousand-word notice body that
      // follows it, and label resolution swept up both. That's not just a
      // display problem — the resulting "label" gets tested against every
      // category below (gender/disability/sensitive/screening), and a huge
      // block of legal text is disturbingly likely to contain a stray
      // keyword match (this one hit "disability" mid-sentence in an
      // unrelated clause and got wrongly answered as a disability
      // question). Bail out before any of that testing happens, not just
      // before queueing for AI — a real question is never this long.
      if (fieldLabel.length > MAX_QUESTION_LABEL_LENGTH) {
        console.log("[DsAutoapply] generic combobox skipped — label suspiciously long (", fieldLabel.length, "chars), likely an over-broad container match, not a real question");
        continue;
      }

      if (button.disabled) {
        console.log("[DsAutoapply] generic combobox skipped (disabled):", fieldLabel);
        continue;
      }
      const signature = fieldSignature(button);
      if (attemptedSignatures.has(signature)) {
        console.log("[DsAutoapply] generic combobox skipped (already attempted):", fieldLabel);
        continue;
      }

      const currentText = comboboxDisplayText(button);
      if (currentText && !PLACEHOLDER_OPTION_TEXT.test(currentText)) {
        // The one exception to never-overwrite: confirmed real (CNA's
        // Workday), the address Country came back as "Japan" from Workday's
        // own saved draft on every reload — the profile says United States
        // — which swapped the whole address section to Japanese fields
        // (Prefecture, Family Name - Kanji). Country is objective profile
        // data, so a different pre-filled country is corrected (and said
        // so in the sidebar). Every other answered field is still left alone.
        const profileCountry = profile?.addressCountry;
        const wrongCountry =
          profileCountry && classify(button) === "addressCountry" && !countryTextMatches(currentText, profileCountry);
        if (!wrongCountry) {
          console.log("[DsAutoapply] generic combobox skipped (already answered):", fieldLabel, "->", currentText);
          continue; // already answered
        }
        attemptedSignatures.add(signature);
        console.warn("[DsAutoapply] country shows", currentText, "but the profile says", profileCountry, "— correcting:", fieldLabel);
        const corrected = await fillCustomCombobox(button, profileCountry, fieldLabel);
        recordResult(
          corrected ? "filled" : "skipped",
          fieldLabel,
          corrected
            ? `${profileCountry} — corrected from "${currentText}" to match the profile`
            : `Shows "${currentText}" but the profile says ${profileCountry} — please correct it`,
        );
        if (corrected) scheduleAddressRefillAfterCountryChange();
        continue;
      }

      const questionText = normalize(fieldLabel);

      if (isGenderIdentityQuestion(questionText)) {
        attemptedSignatures.add(signature);
        const stored = profile?.gender;
        console.log("[DsAutoapply] generic combobox recognized as gender identity, stored value:", stored, "->", fieldLabel);
        if (stored) {
          // The real options only render once the popup opens (unlike a
          // native <select>), so there's nothing to match against yet —
          // hand the raw stored value to fillCustomCombobox at Insert
          // time, same as the AI-answered combobox path does, and let it
          // match against whatever actually appears when opened.
          renderStoredValueSuggestion(fieldLabel, stored, async () => {
            // Confirmed real (Samsara/Greenhouse): options read "Man" /
            // "Cis-man", never "Male" — try the stored value, then its
            // synonyms (GENDER_SYNONYM_GROUPS), in that order.
            const group = GENDER_SYNONYM_GROUPS.find((g) => g.synonyms.includes(normalize(stored)));
            const targets = [stored, ...(group ? group.synonyms.filter((s) => s !== normalize(stored)) : [])];
            let result = { filled: false };
            for (const target of targets) {
              result = await fillCustomComboboxBestEffort(button, target, fieldLabel);
              if (result.filled) break;
            }
            recordResult(result.filled ? "filled" : "skipped", fieldLabel, result.filled ? `${result.value} (from your profile, reviewed)` : "Couldn't find a matching option");
          });
          recordResult("skipped", fieldLabel, "Suggested from your profile — review above and click Insert");
        } else {
          recordResult("skipped", fieldLabel, "Gender identity question — no gender set in your profile, please answer directly");
        }
        continue;
      }

      if (isDisabilityQuestion(questionText)) {
        attemptedSignatures.add(signature);
        const stored = eeoDisabilityText();
        console.log("[DsAutoapply] generic combobox recognized as disability status, stored value:", stored, "->", fieldLabel);
        if (stored) {
          renderStoredValueSuggestion(fieldLabel, stored, async () => {
            const result = await fillCustomComboboxBestEffort(button, stored, fieldLabel);
            recordResult(result.filled ? "filled" : "skipped", fieldLabel, result.filled ? `${result.value} (from the candidate's EEO profile, reviewed)` : "Couldn't find a matching option");
          });
          recordResult("skipped", fieldLabel, "Suggested from the candidate's EEO profile — review above and click Insert");
        } else {
          recordResult("skipped", fieldLabel, "Voluntary demographic question — no disability status set in the candidate's EEO profile, please answer directly");
        }
        continue;
      }

      if (isReferralSourceQuestion(questionText)) {
        attemptedSignatures.add(signature);
        const options = await gatherComboboxOptions(button);
        const choice = pickReferralSourceOption(options);
        if (!choice) {
          console.log("[DsAutoapply] generic combobox recognized as referral source, but no Careers/LinkedIn option among:", options, "->", fieldLabel);
          recordResult("skipped", fieldLabel, "No Careers or LinkedIn option offered — please choose directly");
          continue;
        }
        // Confirmed real (3M's Workday): gatherComboboxOptions' closing click
        // left the list OPEN, so fillCustomCombobox's "already visible
        // before opening" snapshot excluded all 31 options and its own
        // click then closed the list — "zero options rendered" for a
        // LinkedIn that was right there. Close it properly first, and fall
        // back to clicking the exact option directly.
        dismissOpenCombobox(button);
        await new Promise((resolve) => setTimeout(resolve, 250));
        let filled = await fillCustomCombobox(button, choice, fieldLabel);
        if (!filled) filled = await pickComboboxOptionDirect(button, choice);
        console.log("[DsAutoapply] generic combobox recognized as referral source ->", filled ? "filled" : "fill failed", choice, ":", fieldLabel);
        recordResult(filled ? "filled" : "skipped", fieldLabel, filled ? choice : `Couldn't select "${choice}"`);
        continue;
      }

      // Confirmed real (Seagate's SAP SuccessFactors): a dropdown labelled
      // just "Veteran" — "not recognized and label too short to queue".
      // Same saved-answer pick (default: not a protected veteran) and review
      // card as the plain-<select> version in fillScreeningSelect.
      if (isVeteranQuestion(questionText) && !isSensitiveSelfIdQuestion(questionText)) {
        attemptedSignatures.add(signature);
        const options = await gatherComboboxOptions(button);
        const choice = bestVeteranOptionText(options);
        console.log("[DsAutoapply] generic combobox recognized as veteran — options:", options, "-> pick:", choice, ":", fieldLabel);
        if (choice) {
          // Filled directly, no review card — the user's standing rule:
          // veteran defaults to "not a protected veteran", like disability.
          dismissOpenCombobox(button);
          await new Promise((resolve) => setTimeout(resolve, 250));
          const filled = (await fillCustomCombobox(button, choice, fieldLabel)) || (await pickComboboxOptionDirect(button, choice));
          recordResult(filled ? "filled" : "skipped", fieldLabel, filled ? `${choice} (from the candidate's EEO profile)` : `Couldn't select "${choice}" — please choose it directly`);
        } else {
          recordResult("skipped", fieldLabel, "Veteran question — no matching option for the saved answer, please answer directly");
        }
        continue;
      }

      if (isCurrentLocationQuestion(questionText)) {
        attemptedSignatures.add(signature);
        const stored = valueForKey("currentLocation");
        console.log("[DsAutoapply] generic combobox recognized as current location, stored value:", stored, "->", fieldLabel);
        if (stored) {
          renderStoredValueSuggestion(fieldLabel, stored, async () => {
            const result = await fillCustomComboboxBestEffort(button, stored, fieldLabel);
            recordResult(result.filled ? "filled" : "skipped", fieldLabel, result.filled ? `${result.value} (from your profile, reviewed)` : "Couldn't find a matching option");
          });
          recordResult("skipped", fieldLabel, "Suggested from your profile — review above and click Insert");
        } else {
          recordResult("skipped", fieldLabel, "Recognized as a location question, but no address/city is set in the profile — please answer directly");
        }
        continue;
      }

      // Confirmed real (KKR/Greenhouse): "School"/"Degree"/"Discipline" are
      // react-select comboboxes, not the native elements the structured
      // Education-section scanner (classifyStructured/fillRepeatedEntries)
      // looks for — that scan found the wrong container on this page
      // ("0 field(s)" scanned) and never got a chance at them, so they fell
      // all the way through to here, where a short label ("School*" is 7
      // characters) then got rejected even from the generic AI-fallback
      // queue below. Real, already-known Education data (first entry only,
      // same scope convention fillRepeatedEntries already uses) deserved a
      // real shot at these before giving up — checked with the SAME
      // EDUCATION_FIELD_MATCHERS patterns the structured scanner uses.
      // Deliberately excludes startDate/endDate: those match "Start/End
      // date month" comboboxes too, whose real options are spelled-out
      // month names, not a fuzzy match target for a full stored date string.
      // Not on a question — confirmed real (Canonical's Greenhouse): "How did
      // you perform in mathematics at high school?" matched "school" and
      // searched its grade list for "Trine University". Real School / Degree
      // / Discipline labels are short and never a question.
      const rawEducationKey = fieldLabel.includes("?") || fieldLabel.length > 60 ? null : classifyStructured(button, EDUCATION_FIELD_MATCHERS);
      const educationKey = ["institution", "degree", "field"].includes(rawEducationKey) ? rawEducationKey : null;
      if (educationKey) {
        attemptedSignatures.add(signature);
        const stored = profile?.education?.[0]?.[educationKey];
        console.log("[DsAutoapply] generic combobox recognized as education field", educationKey, "stored value:", stored, "->", fieldLabel);
        if (stored) {
          // Confirmed real (KKR/Greenhouse): Degree/Discipline fetch their
          // options from a remote search endpoint keyed on whatever gets
          // typed — the literal stored value ("M.S.", "Information
          // Technology & Management") often returns zero real results,
          // while a short synonym ("master", "information") reliably
          // does. Institution names search fine as-is (confirmed:
          // "Indiana Wesleyan University" matched directly), so only
          // degree/field get an overridden search term.
          const searchTermOverride =
            educationKey === "degree" ? degreeSearchTerm(String(stored))
            : educationKey === "field" ? fieldOfStudySearchTerm(String(stored))
            : undefined;
          renderStoredValueSuggestion(fieldLabel, String(stored), async () => {
            const result = await fillCustomComboboxBestEffort(button, String(stored), fieldLabel, searchTermOverride);
            recordResult(result.filled ? "filled" : "skipped", fieldLabel, result.filled ? `${result.value} (from your resume, reviewed)` : "Couldn't find a matching option");
          });
          recordResult("skipped", fieldLabel, "Suggested from your resume — review above and click Insert");
        } else {
          recordResult("skipped", fieldLabel, `Recognized as "${educationKey}", but no data on file for it — please answer directly`);
        }
        continue;
      }

      if (isPhoneDeviceTypeQuestion(questionText)) {
        attemptedSignatures.add(signature);
        const filled = await fillCustomCombobox(button, "Mobile", fieldLabel);
        console.log("[DsAutoapply] generic combobox recognized as phone device type ->", filled ? "filled Mobile" : "fill failed", ":", fieldLabel);
        recordResult(filled ? "filled" : "skipped", fieldLabel, filled ? "Mobile" : `Couldn't find a matching option for "Mobile"`);
        continue;
      }

      // Address State/City rendered as a custom dropdown — confirmed real
      // (Analog Devices' Workday: "State* Select One"): no branch here
      // handled it, and "State" is too short a label to send to the AI, so
      // it stayed unselected ("The field State is required"). Same stored
      // values the plain-input path uses (valueForKey), filled directly.
      const addressPartKey = classify(button);
      // Street / ZIP lookup boxes in the dropdown scan too (Ford's Oracle
      // Recruiting) — the same exact-address-only pick as fillField's path.
      if (addressPartKey === "addressStreet" || addressPartKey === "addressPostalCode") {
        attemptedSignatures.add(signature);
        const stored = valueForKey(addressPartKey);
        if (!stored) {
          recordResult("skipped", fieldLabel, `No ${addressPartKey === "addressStreet" ? "street" : "ZIP"} saved on the profile — please fill it directly`);
          continue;
        }
        const picked = await fillAddressLookupCombobox(button, addressPartKey, stored, fieldLabel);
        recordResult(
          picked ? "filled" : "skipped",
          fieldLabel,
          picked ||
            (addressPartKey === "addressPostalCode"
              ? `ZIP ${stored} isn't among the suggestions for this city/county — check the ZIP saved on the profile`
              : `No suggestion matches "${stored}" in ${profile?.addressCity || "the saved city"} — please enter the street directly`),
        );
        continue;
      }
      if (addressPartKey === "addressState" || addressPartKey === "addressCity") {
        attemptedSignatures.add(signature);
        const stored = valueForKey(addressPartKey);
        console.log("[DsAutoapply] generic combobox recognized as", addressPartKey, "stored value:", stored, "->", fieldLabel);
        if (!stored) {
          recordResult("skipped", fieldLabel, `No ${addressPartKey === "addressState" ? "state" : "city"} saved on the profile — please choose directly`);
          continue;
        }
        const result = await fillCustomComboboxBestEffort(button, stored, fieldLabel);
        recordResult(result.filled ? "filled" : "skipped", fieldLabel, result.filled ? result.value : `Couldn't find "${stored}" in the list — please choose directly`);
        continue;
      }

      if (isCountryQuestion(questionText)) {
        attemptedSignatures.add(signature);
        // Confirmed real bug: this read profile?.address?.country, but
        // `address` is the flat free-text address STRING field
        // (Candidate.model.js) — country lives at the top-level
        // addressCountry field instead, same as valueForKey("addressCountry")
        // already reads it correctly. `.country` on a string is always
        // undefined, so this suggestion silently never appeared for any
        // custom-combobox-shaped Country field, even with real data set.
        const stored = profile?.addressCountry;
        console.log("[DsAutoapply] generic combobox recognized as country, stored value:", stored, "->", fieldLabel);
        if (stored) {
          renderStoredValueSuggestion(fieldLabel, stored, async () => {
            const result = await fillCustomComboboxBestEffort(button, stored, fieldLabel);
            recordResult(result.filled ? "filled" : "skipped", fieldLabel, result.filled ? `${result.value} (from your profile, reviewed)` : "Couldn't find a matching option");
          });
          recordResult("skipped", fieldLabel, "Suggested from your profile — review above and click Insert");
        } else {
          recordResult("skipped", fieldLabel, "Recognized as a country field, but no country set in your profile — please answer directly");
        }
        continue;
      }

      if (isCitizenshipQuestion(questionText)) {
        attemptedSignatures.add(signature);
        const stored = profile?.citizenshipCountry;
        console.log("[DsAutoapply] generic combobox recognized as citizenship, stored value:", stored, "->", fieldLabel);
        if (stored) {
          renderStoredValueSuggestion(fieldLabel, stored, async () => {
            const result = await fillCustomComboboxBestEffort(button, stored, fieldLabel);
            recordResult(result.filled ? "filled" : "skipped", fieldLabel, result.filled ? `${result.value} (from your profile, reviewed)` : "Couldn't find a matching option");
          });
          recordResult("skipped", fieldLabel, "Suggested from your profile — review above and click Insert");
        } else {
          recordResult("skipped", fieldLabel, "Recognized as a citizenship question, but no citizenship country set in your profile — please answer directly");
        }
        continue;
      }

      if (isSensitiveSelfIdQuestion(questionText)) {
        attemptedSignatures.add(signature);
        const stored = sensitiveSelfIdSingleValue(questionText);
        console.log("[DsAutoapply] generic combobox recognized as sensitive self-ID question, stored value:", stored, "->", fieldLabel);
        // Race: the fixed rule in pickRaceOptionText (Asian, else the
        // Indian-mentioning option), read from the real list — never the AI,
        // and also with no race saved (the user: all candidates are Indian).
        if (isRaceOnlyQuestion(questionText)) {
          const options = await gatherComboboxOptions(button);
          const pick = pickRaceOptionText(options);
          console.log("[DsAutoapply] race combobox: options", options, "-> pick:", pick);
          if (!pick) {
            recordResult("skipped", fieldLabel, "No Asian or Indian option offered — please choose directly");
            continue;
          }
          let result = await fillCustomComboboxBestEffort(button, pick, fieldLabel);
          if (!result.filled && (await pickComboboxOptionDirect(button, pick))) result = { filled: true, value: pick };
          recordResult(result.filled ? "filled" : "skipped", fieldLabel, result.filled ? `${pick} (from the candidate's EEO profile)` : `Couldn't select "${pick}" — please choose directly`);
          continue;
        }
        if (stored) {
          const insertValue = async () => {
            const result = await fillCustomComboboxBestEffort(button, stored, fieldLabel);
            recordResult(
              result.filled ? "filled" : "skipped",
              fieldLabel,
              result.filled ? `${result.value} (from the candidate's EEO profile, reviewed)` : "Couldn't find a matching option",
            );
          };
          if (isRaceOrEthnicityQuestion(questionText)) {
            await insertValue();
          } else {
            renderStoredValueSuggestion(fieldLabel, stored, insertValue);
            recordResult("skipped", fieldLabel, "Suggested from the candidate's EEO profile — review above and click Insert");
          }
        } else {
          recordResult("skipped", fieldLabel, "Voluntary demographic question — left for you to answer directly");
        }
        continue;
      }

      const matcher = matchRadioQuestion(questionText);
      if (!matcher) {
        // Not one of the fixed screening categories — queue for the broader
        // qualification-answering AI pass instead of leaving it silently
        // unanswered. Its real options only exist once opened (unlike a
        // native <select>), so gatherComboboxOptions opens it, reads them,
        // and closes it again right here — the AI gets the field's ACTUAL
        // choices up front, rather than guessing blind and only checking
        // the guess against real options as a fallback once Insert is
        // clicked (fillCustomCombobox still re-opens and matches at insert
        // time too, but now against a guess that was already constrained
        // to one of these options in the first place).
        if (queuedFieldSignatures.has(signature)) continue;
        // The phone number's dial-code picker (same "Phone number" label) —
        // see fillField's matching guard. Never an AI question.
        if (classify(button) === "phone") continue;
        const rawLabel = labelForField(button) || button.getAttribute("aria-label") || "";
        const rawLabelLength = rawLabel.trim().length;
        if (rawLabelLength < 10) {
          console.log("[DsAutoapply] generic combobox not recognized and label too short to queue:", fieldLabel);
          continue;
        }
        if (rawLabelLength > MAX_QUESTION_LABEL_LENGTH) {
          console.log("[DsAutoapply] generic combobox skipped — label suspiciously long (", rawLabelLength, "chars), likely an over-broad container match, not a real question:", fieldLabel);
          continue;
        }
        if (isAddressPartLabel(fieldLabel)) {
          attemptedSignatures.add(signature);
          console.log("[DsAutoapply] address field not sent to the AI:", fieldLabel);
          continue;
        }
        console.log("[DsAutoapply] generic combobox not recognized — queueing for AI:", fieldLabel);
        queuedFieldSignatures.add(signature);
        const options = await gatherComboboxOptions(button);
        pendingClassificationItems.push({
          kind: "combobox",
          button,
          questionText: rawLabel.trim(),
          fieldType: "combobox",
          options,
        });
        continue;
      }

      const answer = radioAnswerForKey(matcher.key, questionText);
      if (answer === null) {
        console.log("[DsAutoapply] generic combobox recognized as", matcher.key, "but no stored preference:", fieldLabel);
        recordResult("skipped", fieldLabel, "Recognized, but no stored preference set yet");
        continue;
      }

      attemptedSignatures.add(signature);
      const wantedText = answer ? "Yes" : "No";
      console.log("[DsAutoapply] generic combobox recognized as", matcher.key, "-> attempting", wantedText, "for:", fieldLabel);
      let filled = await fillCustomCombobox(button, wantedText, fieldLabel);
      let filledWith = wantedText;
      // Work authorization asked as a visa-type list, no Yes/No — confirmed
      // real (Ford's Oracle Recruiting: "What is your work authorization?" ->
      // EAD / F1 OPT / H-1B / ... / "Other Visa Type - company sponsorship
      // required"). The user's rule: fall back to the "Other" visa option.
      if (!filled && matcher.key === "workAuthorized") {
        dismissOpenCombobox(button);
        const options = await gatherComboboxOptions(button);
        const visaPick = pickWorkAuthorizationVisaOption(options);
        console.log("[DsAutoapply] work authorization has no Yes/No — options:", options, "-> pick:", visaPick);
        if (visaPick) {
          await new Promise((resolve) => setTimeout(resolve, 250));
          filled = (await fillCustomCombobox(button, visaPick, fieldLabel)) || (await pickComboboxOptionDirect(button, visaPick));
          filledWith = visaPick;
        }
      }
      // A clearance-level list has no Yes/No — pick its "None" option.
      if (!filled && matcher.key === "activeClearance") {
        dismissOpenCombobox(button);
        const options = await gatherComboboxOptions(button);
        const nonePick = pickNoClearanceOption(options);
        console.log("[DsAutoapply] active clearance has no Yes/No — options:", options, "-> pick:", nonePick);
        if (nonePick) {
          await new Promise((resolve) => setTimeout(resolve, 250));
          filled = (await fillCustomCombobox(button, nonePick, fieldLabel)) || (await pickComboboxOptionDirect(button, nonePick));
          filledWith = nonePick;
        }
      }
      // iCIMS's own dropdown widget (<a class="dropdown-select"> beside a
      // hidden <select>) — same fallback as fillScreeningSelect's.
      if (!filled && button.matches?.('a.dropdown-select[role="combobox"]') && button.previousElementSibling?.tagName === "SELECT") {
        const select = button.previousElementSibling;
        if (matcher.key === "activeClearance") {
          const widgetTexts = [...document.querySelectorAll(`#${CSS.escape(select.id)}_dropdown-results li`)].map((li) => li.textContent.trim());
          filledWith = pickNoClearanceOption(widgetTexts) || filledWith;
        }
        filled = await fillIcimsCustomDropdown(select, filledWith, fieldLabel);
      }
      console.log("[DsAutoapply] generic combobox", filled ? "filled" : "fill failed", ":", fieldLabel, "->", filledWith);
      recordResult(filled ? "filled" : "skipped", fieldLabel, filled ? filledWith : `Couldn't find a matching option for "${wantedText}"`);
    }
    if (sawDetached) {
      console.log("[DsAutoapply] some dropdowns were re-built by the page during this pass — rescanning for the fresh ones");
      setTimeout(() => scanAndFill(document), 1200);
    }
  }

  // For a visa-type work-authorization list: a candidate needing sponsorship
  // (saved, or the default Yes) gets the "Other Visa Type" option; one who
  // doesn't, an "Other" option that doesn't say sponsorship is required —
  // never a specific visa the profile doesn't record. null = leave it.
  function pickWorkAuthorizationVisaOption(optionTexts) {
    // The user's rule (2026-10-15): always the "Other" option, whatever it
    // says — the "Other Visa Type ..." one first, else any "Other".
    const n = (t) => normalize(t);
    const others = optionTexts.filter((t) => /\bother\b/.test(n(t)));
    return others.find((t) => /\bvisa\b/.test(n(t))) || others[0] || null;
  }

  const attemptedCheckboxGroups = new Set();
  const queuedCheckboxGroupNames = new Set();

  // Finds the ancestor <fieldset> that actually holds this checkbox
  // GROUP's question text — confirmed via real HTML (Workday's "Please
  // share your shift preference" -> Night Job/Day Job/...): the individual
  // checkboxes have NO shared `name` attribute at all (unlike radio groups),
  // and the <fieldset> immediately wrapping the checkbox rows has no
  // <legend> of its own — the real question text sits in an OUTER
  // fieldset's <legend>, one level further up, wrapping both that legend
  // and the inner checkbox-rows fieldset. Walks up through nested fieldsets
  // until it finds one that actually has legend text, rather than assuming
  // exactly one level of nesting.
  function questionFieldsetFor(box) {
    let node = box.closest("fieldset");
    while (node) {
      if (node.querySelector("legend")?.textContent?.trim()) return node;
      node = node.parentElement?.closest("fieldset") || null;
    }
    // Lever's checkbox questions ("I identify my ethnicity as") have no
    // fieldset at all — the card itself is the group.
    if (leverQuestionText(box)) return box.closest(".application-question");
    // Rippling's Yes/No checkbox questions: no fieldset, just a
    // <div role="group"> around <div role="checkbox"> options.
    const fieldsetEl = box.closest("fieldset");
    if (fieldsetEl) return fieldsetEl;
    const group = box.closest('[role="group"]');
    const count = group ? group.querySelectorAll('input[type="checkbox"]').length : 0;
    return count >= 2 && count <= 12 ? group : null;
  }

  // Standalone multi-option questions rendered as a GROUP of checkboxes
  // ("Please share your shift preference" -> Night Job / Day Job / Flex
  // Job / ...) rather than radios or a combobox — confirmed real: this was
  // completely invisible before, not because it was unrecognized, but
  // because fillField's generic per-field loop bailed out on every
  // checkbox before ever reaching classification (see the field.type
  // checkbox/radio skip above). A lone checkbox (e.g. Education's "I
  // currently work here") isn't a grouped question and is left to its own
  // existing handling — only fieldsets containing 2+ checkboxes land here.
  async function scanAndFillCheckboxGroups(root) {
    const boxes = deepQueryAll(root, 'input[type="checkbox"]');
    if (boxes.length === 0) return;

    const groups = new Map();
    for (const box of boxes) {
      if (box.disabled) continue;
      const fieldsetEl = questionFieldsetFor(box);
      if (!fieldsetEl) continue;
      if (!groups.has(fieldsetEl)) groups.set(fieldsetEl, []);
      groups.get(fieldsetEl).push(box);
    }

    for (const [fieldsetEl, groupBoxes] of groups) {
      await fillCheckpoint();
      if (groupBoxes.length < 2) continue;

      const legend = fieldsetEl.querySelector("legend");
      const rawQuestionText = (legend?.textContent || "").trim() || leverQuestionText(groupBoxes[0]) || groupQuestionText(groupBoxes);
      // Stable per-question key: the legend's own id if it (or a child) has
      // one (Workday: "checkbox-group-label7"), falling back to the first
      // checkbox's id — DOM elements themselves aren't reused as Set keys
      // here since a re-scan after a step change queries fresh nodes.
      // Lever's boxes have no id; their shared name is just as stable.
      const name = legend?.querySelector("[id]")?.id || legend?.id || groupBoxes[0].id || groupBoxes[0].name;
      if (!name) continue;

      if (attemptedCheckboxGroups.has(name)) continue;
      if (groupBoxes.some((b) => b.checked)) continue; // already answered

      const questionText = normalize(rawQuestionText);

      if (isSensitiveSelfIdQuestion(questionText)) {
        attemptedCheckboxGroups.add(name);
        const label = rawQuestionText || "Demographic question";
        const suggestion = sensitiveSelfIdCheckboxTargets(questionText, groupBoxes);
        if (suggestion) {
          const insertTargets = () => {
            suggestion.targets.forEach((box) => setNativeChecked(box));
            recordResult("filled", label, `${suggestion.displayText} (from the candidate's EEO profile, reviewed)`);
          };
          if (isRaceOrEthnicityQuestion(questionText)) {
            insertTargets();
          } else {
            renderStoredValueSuggestion(label, suggestion.displayText, insertTargets);
            recordResult("skipped", label, "Suggested from the candidate's EEO profile — review above and click Insert");
          }
        } else {
          recordResult("skipped", label, "Voluntary demographic question — left for you to answer directly");
        }
        continue;
      }

      const matcher = matchRadioQuestion(questionText);

      if (!matcher) {
        if (queuedCheckboxGroupNames.has(name)) continue;
        const label = rawQuestionText;
        if (label.length < 10 || label.length > MAX_QUESTION_LABEL_LENGTH) continue;
        queuedCheckboxGroupNames.add(name);
        const options = groupBoxes.map((b) => (labelForField(b) || b.value || "").trim()).filter(Boolean);
        pendingClassificationItems.push({
          kind: "checkboxGroup",
          boxes: groupBoxes,
          questionText: label,
          fieldType: "checkbox",
          options,
        });
        continue; // Not one of the fixed screening categories — leave for the AI qualification-answer fallback.
      }

      const answer = radioAnswerForKey(matcher.key, questionText);
      if (answer === null) {
        recordResult("skipped", rawQuestionText || matcher.key, "Recognized, but no stored preference set yet");
        continue;
      }

      const wantedText = answer ? "yes" : "no";
      const target = groupBoxes.find((b) => {
        const label = normalize(labelForField(b) || b.value || "");
        return label === wantedText || label.startsWith(wantedText);
      });

      attemptedCheckboxGroups.add(name);
      if (target) {
        setNativeChecked(target);
        recordResult("filled", rawQuestionText || matcher.key, wantedText === "yes" ? "Yes" : "No");
      } else {
        recordResult("skipped", rawQuestionText || matcher.key, "Couldn't find a matching Yes/No option");
      }
    }
  }

  const BUTTON_TOGGLE_ANSWER_WORDS = new Set(["yes", "no"]);
  const attemptedButtonToggleGroupParents = new WeakSet();
  const queuedButtonToggleGroupParents = new WeakSet();

  // Resolves the overall question for a group of plain <button> "pill"
  // toggles the same general way groupQuestionText does for real radios:
  // strip every button's own visible text out of the smallest container
  // holding all of them, escalating outward up to 3 levels if that's still
  // too short to be a real question. Buttons don't have the label-for/value
  // association radios do, so this uses each button's raw textContent
  // directly rather than labelForField/.value.
  function buttonToggleGroupQuestionText(buttons) {
    // Confirmed real (Ford's Oracle Recruiting "cx-select-pills"): the
    // question is the group's own aria-label — <ul role="radiogroup"
    // aria-label="Do you meet the legal minimum age requirement…"> around
    // <button role="radio"> pills. Text-stripping found Oracle's validation
    // message instead ("this info is required") and sent THAT to the AI.
    const group = buttons[0]?.closest?.('[role="radiogroup"], [role="group"]');
    if (group && buttons.every((b) => group.contains(b))) {
      const labelled = (group.getAttribute("aria-labelledby") || "")
        .split(/\s+/)
        .map((id) => id && document.getElementById(id)?.textContent?.trim())
        .filter(Boolean)
        .join(" ");
      const own = (group.getAttribute("aria-label") || "").trim() || labelled;
      if (own.length >= 3) return own;
    }
    const optionTexts = buttons.map((b) => normalize(b.textContent || ""));
    function strippedText(container) {
      if (!container) return "";
      let text = normalize(container.textContent || "");
      // Whole words only — a raw substring replace turned "will you now or
      // in the future require sponsorship" into "will you w or ..." by
      // stripping the "no" option out of "now" (confirmed on Mattel).
      for (const opt of optionTexts) {
        if (opt) text = ` ${text} `.replace(` ${opt} `, " ").trim();
      }
      return text.trim();
    }

    let container = buttons[0].parentElement;
    while (container && !buttons.every((b) => container.contains(b))) {
      container = container.parentElement;
    }
    let text = strippedText(container);
    if (text.length >= 10) return text;

    let outer = container?.parentElement;
    for (let i = 0; i < 3 && outer; i++) {
      text = strippedText(outer);
      if (text.length >= 10) return text;
      outer = outer.parentElement;
    }
    return text;
  }

  // Confirmed real (Ashby): "Do you have 3+ years of experience...?" and
  // several other screening questions render as a row of plain <button>
  // "pills" (Yes/No) with no radio/combobox semantics at all — not
  // input[type=radio], not [role=combobox], not
  // button[aria-haspopup=listbox]. These were entirely invisible to every
  // scanner above: never filled, never even flagged as "need attention",
  // since nothing was looking at them. Rather than add yet another
  // site-specific scanner keyed to Ashby's own markup (which is what every
  // fix so far in this file has amounted to, one ATS at a time), this is
  // deliberately behavior-based instead of markup-based: it looks for ANY
  // 2+ sibling <button>s whose OWN visible text is exactly a known short
  // answer word, which should generalize to other sites using the same
  // pill-button pattern without needing their HTML first.
  //
  // Kept deliberately narrow for safety: only "yes"/"no" text qualifies a
  // button as a candidate at all. A real Submit/Next/Continue/Save button's
  // text is essentially never exactly "Yes" or "No", so the risk of ever
  // clicking a real action button by mistake is very low — a much stronger
  // guarantee than trying to maintain a blocklist of action-button phrases,
  // which would always be one unseen ATS away from missing something.
  async function scanAndFillButtonToggleGroups(root) {
    const candidates = deepQueryAll(root, "button").filter((b) => {
      if (b.disabled) return false;
      return BUTTON_TOGGLE_ANSWER_WORDS.has(normalize(b.textContent || ""));
    });
    if (candidates.length === 0) return;

    // Group by shared parent — two separate Yes/No questions elsewhere on
    // the same page must not get merged into one group.
    const groups = new Map();
    for (const button of candidates) {
      const parent = button.parentElement;
      if (!parent) continue;
      if (!groups.has(parent)) groups.set(parent, []);
      groups.get(parent).push(button);
    }

    for (const [parent, groupButtons] of groups) {
      await fillCheckpoint();
      if (groupButtons.length < 2) continue;
      if (attemptedButtonToggleGroupParents.has(parent)) continue;

      // Most of these toggle widgets mark the selected button with
      // aria-pressed="true"; checking that covers the accessible case. A
      // visually-selected-only widget with no ARIA state at all can't be
      // detected this way, but re-clicking an already-selected Yes/No
      // toggle is harmless (confirmed a no-op on every real example seen).
      if (groupButtons.some((b) => b.getAttribute("aria-pressed") === "true")) {
        attemptedButtonToggleGroupParents.add(parent);
        continue;
      }

      const rawQuestionText = buttonToggleGroupQuestionText(groupButtons);
      if (rawQuestionText.length < 10 || rawQuestionText.length > MAX_QUESTION_LABEL_LENGTH) continue;
      const questionText = normalize(rawQuestionText);

      if (
        isGenderIdentityQuestion(questionText) ||
        isDisabilityQuestion(questionText) ||
        isSensitiveSelfIdQuestion(questionText)
      ) {
        attemptedButtonToggleGroupParents.add(parent);
        recordResult("skipped", rawQuestionText, "Voluntary demographic question — left for you to answer directly");
        continue;
      }

      const matcher = matchRadioQuestion(questionText);
      if (!matcher) {
        // Not one of the fixed screening categories — same AI classification
        // queue every other unrecognized widget shape feeds into.
        if (queuedButtonToggleGroupParents.has(parent)) continue;
        queuedButtonToggleGroupParents.add(parent);
        const options = groupButtons.map((b) => normalize(b.textContent || "")).filter(Boolean);
        pendingClassificationItems.push({
          kind: "buttonToggleGroup",
          buttons: groupButtons,
          questionText: rawQuestionText,
          fieldType: "button",
          options,
        });
        continue;
      }

      const answer = radioAnswerForKey(matcher.key, questionText);
      if (answer === null) {
        recordResult("skipped", rawQuestionText, "Recognized, but no stored preference set yet");
        continue;
      }

      attemptedButtonToggleGroupParents.add(parent);
      const wantedWord = answer ? "yes" : "no";
      const target = groupButtons.find((b) => normalize(b.textContent || "") === wantedWord);
      if (target) {
        target.click();
        recordResult("filled", rawQuestionText, answer ? "Yes" : "No");
      } else {
        recordResult("skipped", rawQuestionText, `Couldn't find a matching option for "${answer ? "Yes" : "No"}"`);
      }
    }
  }

  function updateSidebarCounter() {
    if (!sidebarShadow) return;
    const counter = sidebarShadow.querySelector("#dsautoapply-counter");
    if (counter) {
      counter.textContent = skippedCount
        ? `${filledCount} filled, ${skippedCount} need attention`
        : `${filledCount} filled`;
      counter.classList.toggle("attention", skippedCount > 0);
    }
  }

  // Renders the full field-by-field trace in the sidebar itself — built
  // with textContent, not innerHTML, since labels come from the page's own
  // (untrusted) DOM text. Re-renders the whole list each call; the list
  // stays small enough (a few dozen fields per application) for this to be
  // cheap, and it's simpler than diffing.
  function renderFieldResults() {
    const container = sidebarShadow?.querySelector("#dsautoapply-field-results");
    if (!container) return;
    container.innerHTML = "";

    for (const result of fieldResults) {
      const row = document.createElement("div");
      row.className = "field-row";

      const icon = document.createElement("span");
      icon.className = `field-icon ${result.status === "filled" ? "icon-filled" : "icon-skipped"}`;
      icon.textContent = result.status === "filled" ? "✓" : "⚠";

      const text = document.createElement("div");
      text.className = "field-text";
      const labelEl = document.createElement("div");
      labelEl.className = "field-label";
      labelEl.textContent = result.label;
      text.appendChild(labelEl);
      if (result.detail) {
        const detailEl = document.createElement("div");
        detailEl.className = "field-detail";
        detailEl.textContent = result.detail;
        text.appendChild(detailEl);
      }

      row.appendChild(icon);
      row.appendChild(text);
      container.appendChild(row);
    }

    container.scrollTop = container.scrollHeight;
  }

  // Same dispatch pattern as recordResult. Also fixes a real pre-existing
  // bug while it's here: the download link's href was only ever set once,
  // in injectSidebar's initial template — at that point resumeFileUrl is
  // still usually unfetched (it's fetched on-demand, only once an actual
  // file-upload field is found, which can be well after the sidebar
  // renders), so the link likely pointed at "#" even without any iframe
  // involved. Now sets the real href at the moment it's actually shown.
  // The panel's "⬇ Résumé" / "⬇ Cover letter" buttons: always there,
  // whether or not the file was attached (the user's request). Same files
  // the extension attaches — the job's résumé version as a PDF (else the
  // candidate's primary résumé), and that version's cover letter.
  function saveDataUrl(dataUrl, fileName) {
    const anchor = document.createElement("a");
    anchor.href = dataUrl;
    anchor.download = fileName;
    anchor.style.display = "none";
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  }
  // "Ask about any question" box in the sidebar: for a question the scan
  // didn't pick up, the recruiter pastes it in and gets an answer from the
  // candidate's resume and profile (same endpoint as the AI pass, with
  // bestGuess so it gives the closest answer instead of nothing), then
  // copies it into the form themselves. Nothing here touches the page.
  function wireAskBox(shadow) {
    const box = shadow.querySelector("#dsautoapply-ask");
    const input = shadow.querySelector("#dsautoapply-ask-input");
    const answerBox = shadow.querySelector("#dsautoapply-ask-answer");
    const askBtn = shadow.querySelector("#dsautoapply-ask-btn");
    const copyBtn = shadow.querySelector("#dsautoapply-ask-copy-btn");
    const status = shadow.querySelector("#dsautoapply-ask-status");
    const setStatus = (text) => {
      status.textContent = text || "";
      status.classList.toggle("hidden", !text);
    };
    // Keys typed here must not reach the page's own shortcuts (some ATS
    // forms listen on the document and act on Enter/Escape).
    for (const type of ["keydown", "keyup", "keypress"]) {
      box.addEventListener(type, (e) => e.stopPropagation());
    }
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        askBtn.click();
      }
    });

    askBtn.addEventListener("click", async () => {
      const questionText = input.value.trim();
      if (!questionText) {
        setStatus("Paste a question first.");
        return;
      }
      if (!pendingHandoff?.candidateId) {
        setStatus("Pick a candidate first (Apply from the Consultant app, or the extension popup).");
        return;
      }
      askBtn.disabled = true;
      // A new question never shows the previous question's answer.
      answerBox.value = "";
      answerBox.classList.add("hidden");
      copyBtn.classList.add("hidden");
      setStatus("Getting an answer from the candidate's résumé and profile…");
      try {
        if (!resumeRawText) await getResumeFileUrl().catch(() => null); // also loads the résumé text
        const jobDescription = ((await getJobDescriptionText().catch(() => "")) || "").slice(0, 1500);
        const response = await sendMessage({
          type: "API_FETCH",
          path: "/api/v1/extension/answer-qualification-questions",
          options: {
            method: "POST",
            body: JSON.stringify({
              candidateId: pendingHandoff.candidateId,
              jobTitle: pendingHandoff?.jobTitle,
              company: pendingHandoff?.companyName,
              jobDescription,
              resumeText: (resumeRawText || "").slice(0, 6000),
              questions: [{ questionText, options: [] }],
              bestGuess: true,
            }),
          },
        });
        if (!response?.ok) {
          console.warn("[DsAutoapply] ask-a-question failed:", response);
          setStatus(
            response?.status === 401
              ? "Extension disconnected — generate a new token and reconnect (see Settings)."
              : response?.status === 429
                ? "AI rate limit reached — try again later."
                : "Couldn't reach the AI — please try again.",
          );
          return;
        }
        const answer = response.data?.answers?.[0];
        if (!answer) {
          setStatus("The AI couldn't come up with an answer for this one — try rewording the question.");
          return;
        }
        answerBox.value = answer;
        answerBox.classList.remove("hidden");
        copyBtn.classList.remove("hidden");
        setStatus("Check the answer (you can edit it), then Copy and paste it into the form.");
      } catch (error) {
        console.warn("[DsAutoapply] ask-a-question failed:", error);
        setStatus("Couldn't reach the AI — please try again.");
      } finally {
        askBtn.disabled = false;
      }
    });

    copyBtn.addEventListener("click", async () => {
      const text = answerBox.value;
      if (!text) return;
      let copied = false;
      try {
        await navigator.clipboard.writeText(text);
        copied = true;
      } catch {
        // Clipboard API blocked on this page — fall back to selecting the
        // box and the older copy command.
        answerBox.focus();
        answerBox.select();
        try { copied = document.execCommand("copy"); } catch { copied = false; }
      }
      copyBtn.textContent = copied ? "Copied ✓" : "Select & copy manually";
      setTimeout(() => { copyBtn.textContent = "Copy"; }, 1500);
    });
  }

  async function downloadApplicationDocument(kind) {
    if (!pendingHandoff?.candidateId) {
      showAiStatus("Pick a candidate first (Apply from the Consultant app, or the extension popup) — then the résumé and cover letter can be downloaded.");
      return;
    }
    const what = kind === "resume" ? "résumé" : "cover letter";
    showAiStatus(`Downloading the ${what}…`);
    try {
      const fileUrl = await getResumeFileUrl(); // also fills in resumeFileName
      const baseName = (resumeFileName || "resume").replace(/\.(docx?|pdf)$/i, "");
      if (kind === "coverLetter") {
        if (!pendingHandoff?.resumeVersionId) {
          showAiStatus("No job-specific résumé picked, so there's no cover letter to download.");
          return;
        }
        const result = await sendMessage({ type: "API_FETCH_FILE", path: `/api/v1/resume-versions/${pendingHandoff.resumeVersionId}/cover-letter/pdf` });
        if (!result?.ok) {
          showAiStatus(result?.status === 404 ? "This résumé version has no cover letter." : "Couldn't download the cover letter — please try again.");
          return;
        }
        saveDataUrl(result.dataUrl, `${baseName}_Cover_Letter.pdf`);
        showAiStatus(`Cover letter downloaded (${baseName}_Cover_Letter.pdf).`);
        return;
      }
      if (pendingHandoff?.resumeVersionId) {
        const pdf = await sendMessage({ type: "API_FETCH_FILE", path: `/api/v1/resume-versions/${pendingHandoff.resumeVersionId}/pdf` });
        if (pdf?.ok) {
          saveDataUrl(pdf.dataUrl, `${baseName}.pdf`);
          showAiStatus(`Résumé downloaded (${baseName}.pdf).`);
          return;
        }
      }
      // No job version (or its PDF failed): the original résumé file.
      const original = fileUrl ? await sendMessage({ type: "FETCH_FILE_AS_DATA_URL", url: fileUrl }) : null;
      if (!original?.ok) {
        showAiStatus("Couldn't download the résumé — please try again.");
        return;
      }
      saveDataUrl(original.dataUrl, resumeFileName || "resume.pdf");
      showAiStatus(`Résumé downloaded (${resumeFileName || "resume.pdf"}).`);
    } catch (error) {
      console.warn("[DsAutoapply] document download failed:", kind, error);
      showAiStatus(`Couldn't download the ${what} — please try again.`);
    }
  }

  function showManualResumePrompt() {
    if (!resumeFileUrl) return;
    if (window.self !== window.top) {
      window.top.postMessage({ source: "dsautoapply-extension", type: "remote-resume-prompt", resumeFileUrl }, "*");
      return;
    }
    showManualResumePromptLocal(resumeFileUrl);
  }

  function showManualResumePromptLocal(url) {
    if (!sidebarShadow) return;
    const link = sidebarShadow.querySelector("#dsautoapply-resume-link");
    if (!link) return;
    const anchor = link.querySelector("a");
    if (anchor) anchor.href = url;
    link.classList.remove("hidden");
  }

  // Purely informational — new fields appeared (e.g. you moved to the next
  // step of a multi-step form), but we don't touch them automatically
  // anymore. Just nudges you to click "Fill this application" again.
  // Same dispatch pattern as recordResult/showAiStatus.
  //
  // Confirmed real, serious bug: an AI suggestion card already on screen
  // holds a direct reference to the exact field/combobox element it was
  // built for. The DOM churn that makes this function fire at all (Workday
  // re-rendering part of the form) can swap that element out for a brand
  // new node with the same label — the old card's Insert button is left
  // pointing at a detached ghost. Clicking it still ran end-to-end (no
  // error, card removed normally) but every lookup off that dead node
  // found nothing ("zero options rendered"), so it silently reported
  // "Couldn't find a matching option" instead of ever filling the field,
  // with no indication anything was stale. Since this file deliberately
  // never auto-touches the DOM for a re-render like this on its own, the
  // only safe response is to clear every pending suggestion now — paired
  // with clearing the per-frame queue-dedup trackers so the same
  // still-unfilled field is free to be re-collected against its fresh live
  // element the next time "AI-fill remaining questions" runs, instead of
  // being silently skipped forever as "already queued."
  function showNewFieldsPrompt() {
    queuedFieldSignatures.clear();
    queuedRadioGroupNames.clear();
    queuedCheckboxGroupNames.clear();
    pendingClassificationItems = [];

    if (window.self !== window.top) {
      window.top.postMessage({ source: "dsautoapply-extension", type: "remote-new-fields-prompt" }, "*");
      return;
    }
    if (!sidebarShadow) return;
    const counter = sidebarShadow.querySelector("#dsautoapply-counter");
    if (counter) counter.textContent = "New fields detected — click Fill again";
    const resultsContainer = sidebarShadow.querySelector("#dsautoapply-ai-results");
    if (resultsContainer) resultsContainer.innerHTML = "";
  }

  // Sets the sidebar host's position via a <style> tag's textContent
  // (targeting it through the `:host` selector from inside its own shadow
  // root) instead of the `host.style.xxx = ...` property this used to use.
  // Confirmed real: strict CSP sites (Greenhouse's MyGreenhouse portal —
  // `style-src 'self' job-seekers.cdn.greenhouse.io 'nonce-...'`) silently
  // block every inline-style property assignment, which broke the
  // sidebar's positioning, drag-to-move, icon colors, and every show/hide
  // toggle (AI status message, manual-resume-download link, the
  // field-results collapse panel) — hundreds of blocked-and-logged
  // attempts per session, one for every drag mousemove alone. A <style>
  // element's text content isn't restricted the same way (our base
  // stylesheet below already proves that — it renders fine on every site),
  // so this rewrites the same rule's text instead of ever touching
  // `.style` directly.
  //
  // Confirmed real (BambooHR), and the reason this is unconditionally
  // position:fixed again: an earlier version tried to render the sidebar
  // INSIDE whichever iframe actually held the form (BambooHR embeds its
  // real application form in one), simulating fixed positioning with JS
  // math since a non-internally-scrolling iframe can't natively track the
  // outer page's scroll. That chased one edge case after another — the
  // iframe not starting at true viewport y=0, a sticky header painted over
  // its top edge, the iframe being narrower than the true viewport and
  // clipping the sidebar's right side — because faking "fixed" inside a
  // nested, independently-laid-out box fundamentally has no end of edge
  // cases. The sidebar now ALWAYS lives in the top frame, where native
  // position:fixed just works with zero simulation; see injectSidebar's
  // top-frame-only guard and the remote-suggestion bridge below for how a
  // form living inside an iframe still gets its results shown here.
  function setHostPosition(host, styleEl, { top, left, right }) {
    const rules = [];
    if (top !== undefined) rules.push(`top: ${top}`);
    if (left !== undefined) rules.push(`left: ${left}`);
    if (right !== undefined) rules.push(`right: ${right}`);
    styleEl.textContent = `:host { position: fixed !important; z-index: 2147483647 !important; ${rules.join("; ")}; }`;
  }

  // Confirmed real: the bubble (44x44) can be dragged into a corner (e.g.
  // bottom-right) with no issue, since it's small enough to always fit —
  // but restoring the full panel (300px wide, up to 100vh-32px tall) at
  // that SAME top/left corner pushed most of it off-screen, since nothing
  // re-clamped position for the new, much larger size. Reuses the same
  // clamp math the drag handler already does, just against the CURRENT
  // position instead of a live mouse coordinate.
  function clampHostToViewport(host, positionStyle) {
    const rect = host.getBoundingClientRect();
    const maxX = Math.max(0, window.innerWidth - host.offsetWidth);
    const maxY = Math.max(0, window.innerHeight - host.offsetHeight);
    const x = Math.max(0, Math.min(maxX, rect.left));
    const y = Math.max(0, Math.min(maxY, rect.top));
    setHostPosition(host, positionStyle, { top: `${y}px`, left: `${x}px` });
  }

  // On minimize, snaps the bubble to whichever SIDE (left or right) the
  // panel was closer to when minimized — never to the top/bottom edge,
  // per explicit instruction, so it never ends up straddling content near
  // the very top or bottom of the page. Only decides the initial spot;
  // the bubble is still freely draggable anywhere (including top/bottom)
  // afterward. previousRect is the panel's own rect, captured BEFORE
  // shrinking to bubble size — host.offsetWidth/Height by the time this
  // runs already reflect the new, smaller bubble.
  function snapBubbleToSide(host, positionStyle, previousRect) {
    const margin = 16;
    const previousCenterX = previousRect.left + previousRect.width / 2;
    const x =
      previousCenterX < window.innerWidth / 2
        ? margin
        : Math.max(margin, window.innerWidth - host.offsetWidth - margin);
    const maxY = Math.max(0, window.innerHeight - host.offsetHeight);
    const y = Math.max(0, Math.min(maxY, previousRect.top));
    setHostPosition(host, positionStyle, { top: `${y}px`, left: `${x}px` });
  }

  function injectSidebar() {
    // Re-creates itself if the previously-injected host was ripped out of
    // the DOM — confirmed real on React-hydrated ATS pages (Greenhouse's
    // embed widget included) that re-render their whole tree after an
    // initial load, silently wiping any sibling node appended directly to
    // <html> that React doesn't know about. scanAndFill keeps working
    // through this (it re-queries the live DOM fresh every call), but the
    // sidebar itself would otherwise vanish for good after just one such
    // re-render, with nothing left to recreate it.
    if (sidebarShadow && sidebarHost?.isConnected) return;
    sidebarShadow = null;
    sidebarHost = null;
    // Hard guard, not just a call-site convention — the sidebar UI only
    // ever lives in the top frame now (see setHostPosition's comment for
    // why). A non-top frame that finds fillable fields still scans/fills
    // them locally; its results reach this sidebar via the remote-message
    // bridge instead of rendering a second copy of the UI in its own DOM.
    if (window.self !== window.top) return;

    const host = document.createElement("div");
    host.id = "dsautoapply-autofill-host";
    document.documentElement.appendChild(host);

    const shadow = host.attachShadow({ mode: "open" });
    shadow.innerHTML = `
      <style id="dsautoapply-position-style"></style>
      <style>
        .hidden { display: none !important; }
        * { box-sizing: border-box; }
        .panel {
          font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
          line-height: 1.4;
          background: #ffffff;
          color: #1f2937;
          border-radius: 16px;
          padding: 16px;
          box-shadow: 0 12px 32px rgba(15,23,42,0.16), 0 2px 8px rgba(15,23,42,0.08);
          border: 1px solid #eef0f3;
          width: 300px;
          /* Confirmed real: with both the AI-suggestions and field-results
             sections populated, the panel's total height (title + buttons +
             up to 320px of suggestions + up to 280px of results + padding)
             can easily exceed a non-maximized browser window — it ran off
             the bottom of the screen entirely, and with nowhere left to
             drag it TO, vertical dragging looked broken even after fixing
             the clamp math. Capping the panel itself to the viewport height
             (minus the same 16px margin used for its default position) with
             its own scrollbar guarantees it always fits and can always be
             dragged, instead of growing without bound. */
          max-height: calc(100vh - 32px);
          overflow-y: auto;
        }
        /* Confirmed real (Ashby's application form): text rows rendered
           visually overlapping/interleaved, even for short, ordinary fields
           (Full Name, Email...) with nothing wrong in their content. Shadow
           DOM isolates SELECTOR rules from the host page, but it does NOT
           reset inherited properties already computed on our injected host
           element before they cascade into this shadow tree — a page-wide
           reset (e.g. a Tailwind-style near-zero line-height on divs)
           applied to #dsautoapply-autofill-host in the light DOM flows straight
           through to every element in here unless something inside
           explicitly overrides it. The .panel rule above sets a sane
           default, but only for properties that are actually INHERITED —
           line-height and font-size are, but element box sizing isn't, so
           this belt-and-suspenders rule forces every element in the sidebar
           back to normal flow regardless of what leaked in.
        */
        .panel, .panel * { line-height: 1.4; box-sizing: border-box; }
        .title { font-weight: 700; font-size: 14px; margin-bottom: 12px; display: flex; align-items: center; gap: 8px; cursor: move; user-select: none; color: #111827; }
        .dot { width: 8px; height: 8px; border-radius: 50%; background: #22c55e; flex: 0 0 auto; }
        #dsautoapply-minimize-btn {
          margin: 0 0 0 auto; width: auto; padding: 2px 8px; font-size: 16px; line-height: 1;
          background: transparent; color: #9ca3af; box-shadow: none; border-radius: 6px;
        }
        #dsautoapply-minimize-btn:hover { background: #f3f4f6; color: #374151; opacity: 1; }
        /* Collapsed form of the whole sidebar — a small draggable circle that
           stays out of the way of the actual application form underneath,
           while still being one click away instead of gone entirely (the
           only other way to get the panel back is re-clicking the browser
           toolbar icon, which most people won't think to do mid-application). */
        #dsautoapply-bubble {
          position: relative;
          width: 44px; height: 44px; border-radius: 50%; cursor: default; user-select: none;
          background: #C02C2A; box-shadow: 0 8px 20px rgba(15,23,42,0.28), 0 2px 6px rgba(15,23,42,0.12);
          display: flex; align-items: center; justify-content: center;
          font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
          font-weight: 700; font-size: 13px; color: #fff;
        }
        #dsautoapply-bubble:hover { opacity: 0.92; }
        #dsautoapply-bubble .dot {
          position: absolute; top: -1px; right: -1px;
          width: 10px; height: 10px; border: 2px solid #fff;
        }
        #dsautoapply-counter {
          display: inline-flex; align-items: center; font-size: 12px; font-weight: 600;
          color: #166534; background: #ecfdf5; border: 1px solid #bbf7d0; border-radius: 999px;
          padding: 4px 10px; margin-bottom: 12px; cursor: pointer;
        }
        #dsautoapply-counter.attention { color: #92400e; background: #fffbeb; border-color: #fde68a; }
        button {
          margin-top: 8px; width: 100%; border: none; border-radius: 10px; padding: 11px 14px;
          font-size: 13px; font-weight: 600; cursor: pointer; font-family: inherit;
          transition: opacity 0.15s ease, transform 0.05s ease;
        }
        button:active { transform: scale(0.99); }
        button:hover { opacity: 0.92; }
        button:disabled { opacity: 0.5; cursor: default; }
        #dsautoapply-fill-btn { background: #C02C2A; color: #fff; box-shadow: 0 4px 10px rgba(192,44,42,0.25); }
        #dsautoapply-ai-fill-btn { background: #f3f4f6; color: #374151; border: 1px solid #e5e7eb; }
        #dsautoapply-fill-btn:disabled, #dsautoapply-ai-fill-btn:disabled { opacity: 0.6; cursor: progress; box-shadow: none; }
        #dsautoapply-fill-controls { display: flex; gap: 8px; margin-top: 8px; }
        #dsautoapply-fill-controls.hidden { display: none; }
        #dsautoapply-fill-controls button { flex: 1; margin: 0; padding: 8px 10px; font-size: 12.5px; font-weight: 600; border-radius: 8px; cursor: pointer; }
        #dsautoapply-pause-btn { background: #fff7ed; color: #9a3412; border: 1px solid #fed7aa; }
        #dsautoapply-stop-btn { background: #fef2f2; color: #b91c1c; border: 1px solid #fecaca; }
        #dsautoapply-resume-link { margin-top: 10px; font-size: 11.5px; color: #6b7280; background: #f9fafb; border-radius: 8px; padding: 8px 10px; }
        #dsautoapply-resume-link a { color: #C02C2A; font-weight: 600; text-decoration: none; }
        #dsautoapply-resume-link a:hover { text-decoration: underline; }
        #dsautoapply-ai-status { font-size: 11.5px; color: #6b7280; margin-top: 8px; }
        #dsautoapply-ai-results { max-height: 320px; overflow-y: auto; margin-top: 8px; }
        .ai-item { background: #f9fafb; border: 1px solid #eef0f3; border-radius: 10px; padding: 10px; margin-top: 8px; }
        .ai-item-header { display: flex; justify-content: space-between; align-items: flex-start; gap: 6px; margin-bottom: 6px; }
        .ai-question { font-size: 11.5px; font-weight: 600; color: #374151; }
        .ai-dismiss-btn { flex: 0 0 auto; background: none !important; border: none; color: #9ca3af;
                           font-size: 14px; line-height: 1; cursor: pointer; padding: 0 2px !important;
                           margin: 0 !important; width: auto !important; }
        .ai-dismiss-btn:hover { color: #374151; opacity: 1; }
        .ai-answer-box { width: 100%; box-sizing: border-box; font-family: inherit; font-size: 12px;
                          background: #fff; color: #1f2937; border: 1px solid #e5e7eb; border-radius: 8px;
                          padding: 8px; resize: vertical; min-height: 50px; }
        .ai-answer-box:focus { outline: none; border-color: #C02C2A; }
        .ai-insert-btn { margin-top: 6px; background: #16a34a; color: #fff; }
        #dsautoapply-field-results { max-height: 280px; overflow-y: auto; margin-top: 12px; border-top: 1px solid #f1f2f4; padding-top: 10px; }
        .field-row { display: flex; gap: 8px; padding: 6px 0; border-bottom: 1px solid #f6f7f8; }
        .field-row:last-child { border-bottom: none; }
        .field-icon { flex: 0 0 auto; font-size: 12px; line-height: 1.5; width: 16px; text-align: center; }
        .field-icon.icon-filled { color: #16a34a; }
        .field-icon.icon-skipped { color: #d97706; }
        .field-text { flex: 1 1 auto; min-width: 0; }
        .field-label { font-size: 12px; font-weight: 500; color: #1f2937; word-break: break-word; }
        .field-detail { font-size: 11px; color: #9ca3af; margin-top: 1px; word-break: break-word; }
        #dsautoapply-download-row { display: flex; gap: 8px; margin-top: 8px; }
        #dsautoapply-download-row button { flex: 1; width: auto !important; margin: 0 !important; padding: 7px 10px !important; font-size: 12px !important;
                                       font-weight: 600; border-radius: 8px; cursor: pointer; background: #fff; color: #374151; border: 1px solid #d1d5db; }
        #dsautoapply-download-row button:disabled { opacity: 0.6; cursor: default; }
        #dsautoapply-suggest-list { margin-top: 10px; border-top: 1px solid #f1f2f4; padding-top: 8px; }
        .suggest-heading { font-size: 11px; font-weight: 600; color: #6b7280; margin-bottom: 4px; }
        .suggest-row { display: flex; align-items: flex-start; gap: 8px; padding: 6px 0; border-bottom: 1px solid #f6f7f8; }
        .suggest-row:last-child { border-bottom: none; }
        .suggest-text { flex: 1 1 auto; min-width: 0; }
        .suggest-label { font-size: 12px; color: #1f2937; word-break: break-word; }
        .suggest-note { font-size: 11px; color: #9ca3af; margin-top: 1px; }
        #dsautoapply-ask { margin-top: 10px; border-top: 1px solid #f1f2f4; padding-top: 8px; }
        #dsautoapply-ask-input { min-height: 44px; }
        #dsautoapply-ask-row { display: flex; gap: 8px; margin-top: 6px; }
        #dsautoapply-ask-row button { flex: 1; width: auto !important; margin: 0 !important; padding: 7px 10px !important; font-size: 12px !important;
                                  font-weight: 600; border-radius: 8px; cursor: pointer; }
        #dsautoapply-ask-btn { background: #eef2ff; color: #4338ca; border: 1px solid #c7d2fe; }
        #dsautoapply-ask-copy-btn { background: #fff; color: #374151; border: 1px solid #d1d5db; }
        #dsautoapply-ask-row button:disabled { opacity: 0.6; cursor: default; }
        #dsautoapply-ask-answer { margin-top: 6px; }
        #dsautoapply-ask-status { font-size: 11px; color: #6b7280; margin-top: 4px; }
        .suggest-btn { flex: 0 0 auto; width: auto !important; margin: 0 !important; padding: 5px 10px !important;
                       font-size: 11.5px !important; background: #eef2ff; color: #4338ca; border: 1px solid #c7d2fe; }
      </style>
      <div class="panel" id="dsautoapply-panel">
        <div class="title">
          <span class="dot"></span> ${BRAND_NAME}
          <button id="dsautoapply-minimize-btn" title="Minimize">–</button>
        </div>
        <div id="dsautoapply-counter" title="Click to show/hide details">Ready</div>
        <button id="dsautoapply-fill-btn">Fill this application</button>
        <button id="dsautoapply-ai-fill-btn">AI-fill remaining questions</button>
        <div id="dsautoapply-fill-controls" class="hidden">
          <button id="dsautoapply-pause-btn">❚❚ Pause</button>
          <button id="dsautoapply-stop-btn">■ Stop</button>
        </div>
        <div id="dsautoapply-download-row">
          <button id="dsautoapply-dl-resume-btn" title="Download the résumé for this application">⬇ Résumé</button>
          <button id="dsautoapply-dl-cover-btn" title="Download the cover letter for this application">⬇ Cover letter</button>
        </div>
        <div id="dsautoapply-ask">
          <div class="suggest-heading">Ask about any question</div>
          <textarea id="dsautoapply-ask-input" class="ai-answer-box" placeholder="Paste a question from the form…"></textarea>
          <textarea id="dsautoapply-ask-answer" class="ai-answer-box hidden" placeholder="Answer"></textarea>
          <div id="dsautoapply-ask-row">
            <button id="dsautoapply-ask-btn">Get answer</button>
            <button id="dsautoapply-ask-copy-btn" class="hidden">Copy</button>
          </div>
          <div id="dsautoapply-ask-status" class="hidden"></div>
        </div>
        <div id="dsautoapply-ai-status" class="hidden"></div>
        <div id="dsautoapply-ai-results"></div>
        <div id="dsautoapply-suggest-list"></div>
        <div id="dsautoapply-field-results"></div>
        <div id="dsautoapply-resume-link" class="hidden">
          Couldn't auto-attach your resume —
          <a href="${resumeFileUrl || "#"}" target="_blank" rel="noopener noreferrer">download it here</a>
          and attach it manually.
        </div>
      </div>
      <div id="dsautoapply-bubble" class="hidden" title="Click to restore ${BRAND_NAME}">${BRAND_INITIALS}<span class="dot"></span></div>
    `;

    sidebarShadow = shadow;
    sidebarHost = host;
    setHostPosition(host, shadow.querySelector("#dsautoapply-position-style"), { top: "16px", right: "16px" });
    shadow.querySelector("#dsautoapply-fill-btn").addEventListener("click", () => triggerEverywhere("remote-trigger-fill"));
    shadow.querySelector("#dsautoapply-ai-fill-btn").addEventListener("click", () => triggerEverywhere("remote-trigger-ai-fill"));
    shadow.querySelector("#dsautoapply-pause-btn").addEventListener("click", () => {
      const paused = !fillControl.paused;
      setFillControl({ paused });
      showAiStatus(paused ? "Paused — click Resume to continue, or Stop to end the fill." : "");
    });
    shadow.querySelector("#dsautoapply-stop-btn").addEventListener("click", () => {
      setFillControl({ stopped: true });
      showAiStatus("Stopped — nothing more will be filled until you click Fill this application again.");
    });
    for (const [id, kind] of [["#dsautoapply-dl-resume-btn", "resume"], ["#dsautoapply-dl-cover-btn", "coverLetter"]]) {
      const btn = shadow.querySelector(id);
      btn.addEventListener("click", async () => {
        btn.disabled = true;
        try {
          await downloadApplicationDocument(kind);
        } finally {
          btn.disabled = false;
        }
      });
    }
    wireAskBox(shadow);
    renderBusyButtons();
    shadow.querySelector("#dsautoapply-counter").addEventListener("click", () => {
      const details = shadow.querySelector("#dsautoapply-field-results");
      details.classList.toggle("hidden");
    });
    // Minimize/restore — collapses the whole panel into a small draggable
    // bubble instead of the candidate having no way to get the form
    // underneath fully visible again short of closing the tab. Toggling
    // which of the two elements is hidden is enough on its own; nothing
    // about their content needs to change between states.
    const panel = shadow.querySelector("#dsautoapply-panel");
    const bubble = shadow.querySelector("#dsautoapply-bubble");
    const minimizeBtn = shadow.querySelector("#dsautoapply-minimize-btn");
    // Sits inside .title, which is the drag handle below — its own
    // mousedown would otherwise bubble up and start a drag the instant
    // someone tries to click this button, since bubbling happens
    // independently of the click handler underneath.
    minimizeBtn.addEventListener("mousedown", (e) => e.stopPropagation());
    const positionStyle = shadow.querySelector("#dsautoapply-position-style");
    minimizeBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const panelRect = host.getBoundingClientRect(); // still the full panel here, before hiding it
      panel.classList.add("hidden");
      bubble.classList.remove("hidden");
      snapBubbleToSide(host, positionStyle, panelRect);
    });
    bubble.addEventListener("click", () => {
      bubble.classList.add("hidden");
      panel.classList.remove("hidden");
      // The bubble can sit in a corner it fits fine in (44x44) that the
      // much larger restored panel wouldn't — re-clamp to the new size.
      clampHostToViewport(host, positionStyle);
    });
    makeDraggable(host, shadow.querySelector(".title"), positionStyle);
    makeDraggable(host, bubble, positionStyle);
  }

  // Drags by the title bar — updates the host's own top/left (switching off
  // the initial top/right positioning once moved) and clamps to the
  // viewport so it can't be dragged off-screen and become unreachable.
  function makeDraggable(host, handle, positionStyle) {
    let dragging = false;
    let offsetX = 0;
    let offsetY = 0;
    // Confirmed real (the minimize bubble, which is both the drag handle
    // AND a click-to-restore target — .title has no click behavior of its
    // own, so this never mattered there): mouseup still fires a native
    // "click" on the handle afterward even after a real drag, as long as
    // mousedown and mouseup landed on the same element — which they always
    // do here, since the whole point is dragging the bubble without
    // letting go over something else. Without distinguishing the two, any
    // drag ended in the panel silently popping back open right after.
    let moved = false;
    let startX = 0;
    let startY = 0;

    handle.addEventListener("mousedown", (e) => {
      dragging = true;
      moved = false;
      startX = e.clientX;
      startY = e.clientY;
      const rect = host.getBoundingClientRect();
      offsetX = e.clientX - rect.left;
      offsetY = e.clientY - rect.top;
      e.preventDefault();
    });

    // Capture phase: needs to run and decide whether to suppress the click
    // BEFORE the handle's own click listener (e.g. the bubble's
    // restore-the-panel handler) gets a chance to react to it.
    handle.addEventListener(
      "click",
      (e) => {
        if (moved) {
          e.stopImmediatePropagation();
          e.preventDefault();
          // Confirmed real: capture-phase listeners on an ANCESTOR
          // (.title) also fire for clicks that start on a DESCENDANT
          // (the minimize button lives inside .title) — including ones
          // whose own mousedown never reaches .title at all (it's stopped
          // via stopPropagation there). Left at true, one single real
          // drag of the title bar would silently swallow every future
          // click on the minimize button forever, since nothing else
          // ever resets it back to false. Consumed here as a one-shot: it
          // only ever suppresses the exact click immediately following a
          // real drag, never an unrelated later one.
          moved = false;
        }
      },
      { capture: true },
    );

    document.addEventListener("mousemove", (e) => {
      if (!dragging) return;
      // A few pixels of jitter on an intended plain click shouldn't count
      // as "moved" — only real dragging should suppress the click.
      if (Math.abs(e.clientX - startX) > 3 || Math.abs(e.clientY - startY) > 3) {
        moved = true;
      }
      // Confirmed real: the sidebar's content (title + buttons + AI
      // suggestion cards + field results) can easily run 700-800px tall —
      // taller than a non-maximized browser window. window.innerHeight -
      // host.offsetHeight then goes NEGATIVE, and Math.min against a
      // negative number pins y to that same negative value no matter where
      // the mouse is — vertical dragging looked completely dead while
      // horizontal (bounded by the much smaller sidebar width, rarely
      // exceeding the window's width) worked fine. Clamping each max bound
      // to at least 0 keeps genuine dragging room whenever the sidebar
      // actually fits, and degrades to "pinned at the edge" instead of
      // "stuck at an unreachable negative offset" when it doesn't.
      const maxX = Math.max(0, window.innerWidth - host.offsetWidth);
      const maxY = Math.max(0, window.innerHeight - host.offsetHeight);
      const x = Math.max(0, Math.min(maxX, e.clientX - offsetX));
      const y = Math.max(0, Math.min(maxY, e.clientY - offsetY));
      setHostPosition(host, positionStyle, { top: `${y}px`, left: `${x}px` });
    });

    document.addEventListener("mouseup", () => {
      dragging = false;
    });
  }

  // Same dispatch pattern as recordResult — see its comment.
  // Pause / Stop for a running fill or AI-fill pass (panel buttons shown
  // while busy). Every fill loop calls fillCheckpoint() before its next
  // field/question: paused -> wait there until Resume; stopped -> abort the
  // pass (FILL_STOPPED, caught by scanAndFill/handleAiFillClick). Stop also
  // holds off the automatic re-scans (page changes) until the user clicks
  // Fill again — otherwise the observer would just start a new pass. The
  // field being worked on finishes first; nothing is cut off mid-value.
  const FILL_STOPPED = new Error("fill stopped by the user");
  const fillControl = { paused: false, stopped: false };
  async function fillCheckpoint() {
    if (!fillInProgress && !aiFillRunning) return;
    while (fillControl.paused && !fillControl.stopped) {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    if (fillControl.stopped) throw FILL_STOPPED;
  }

  // Applies a Pause/Resume/Stop here and relays it to every iframe (forms
  // like BambooHR's live in one), the same way the Fill buttons reach them.
  function setFillControl(change, { relay = true } = {}) {
    Object.assign(fillControl, change);
    if (change.stopped) fillControl.paused = false;
    console.log("[DsAutoapply] fill control:", JSON.stringify(fillControl));
    if (relay) {
      for (const iframe of document.querySelectorAll("iframe")) {
        try {
          iframe.contentWindow?.postMessage({ source: "dsautoapply-extension", type: "remote-fill-control", change }, "*");
        } catch {
          // Cross-origin frame that rejected the call — nothing to relay to.
        }
      }
    }
    renderBusyButtons();
  }

  // Busy state for the panel's two buttons: greyed out with "Filling…" /
  // "AI answering…" while a fill or AI-fill pass runs in ANY frame (iframe
  // forms report here like their field results do). Counted per kind so
  // overlapping passes in several frames all have to finish first; a
  // 3-minute safety reset so a frame that vanished mid-pass (navigation)
  // can never leave the buttons stuck disabled.
  const busyCounts = { fill: 0, ai: 0 };
  let busySafetyTimer = null;
  function setBusy(kind, on) {
    if (window.self !== window.top) {
      try {
        window.top.postMessage({ source: "dsautoapply-extension", type: "remote-busy", kind, on }, "*");
      } catch {
        // Top frame unreachable — nothing to grey out.
      }
      return;
    }
    busyCounts[kind] = Math.max(0, busyCounts[kind] + (on ? 1 : -1));
    clearTimeout(busySafetyTimer);
    if (busyCounts.fill || busyCounts.ai) {
      const armSafetyReset = () => {
        busySafetyTimer = setTimeout(() => {
          // A paused pass is legitimately idle — keep Resume/Stop available.
          if (fillControl.paused) return armSafetyReset();
          busyCounts.fill = 0;
          busyCounts.ai = 0;
          renderBusyButtons();
        }, 180000);
      };
      armSafetyReset();
    }
    renderBusyButtons();
  }

  function renderBusyButtons() {
    if (!sidebarShadow) return;
    const fillBtn = sidebarShadow.querySelector("#dsautoapply-fill-btn");
    const aiBtn = sidebarShadow.querySelector("#dsautoapply-ai-fill-btn");
    if (!fillBtn || !aiBtn) return;
    const busy = busyCounts.fill > 0 || busyCounts.ai > 0;
    fillBtn.disabled = busy;
    aiBtn.disabled = busy;
    fillBtn.textContent = busyCounts.fill > 0 ? (fillControl.paused ? "Paused" : "Filling…") : "Fill this application";
    aiBtn.textContent = busyCounts.ai > 0 ? (fillControl.paused ? "Paused" : "AI answering…") : "AI-fill remaining questions";
    const controls = sidebarShadow.querySelector("#dsautoapply-fill-controls");
    const pauseBtn = sidebarShadow.querySelector("#dsautoapply-pause-btn");
    if (controls && pauseBtn) {
      controls.classList.toggle("hidden", !busy);
      pauseBtn.textContent = fillControl.paused ? "▶ Resume" : "❚❚ Pause";
    }
  }

  function showAiStatus(text) {
    if (window.self !== window.top) {
      window.top.postMessage({ source: "dsautoapply-extension", type: "remote-ai-status", text }, "*");
      return;
    }
    if (!sidebarShadow) return;
    const status = sidebarShadow.querySelector("#dsautoapply-ai-status");
    if (!status) return;
    status.textContent = text;
    status.classList.toggle("hidden", !text);
  }

  // Fields still empty after the deterministic pass, with a resolvable
  // label that reads like an actual question — not just any empty field.
  // These go to the AI-fill path, never auto-answered.
  // True for the "Select..."-style custom dropdown widgets handled by
  // fillCustomCombobox (Workday's button[aria-haspopup="listbox"],
  // Darwinbox/react-select's [role="combobox"] — including the case where
  // that role sits directly on an <input type="text">, which is why this
  // check has to run before collectUnansweredQuestions treats a text input
  // as free text).
  function isComboboxField(field) {
    return (
      field.matches('[role="combobox"]') ||
      field.getAttribute("aria-haspopup") === "listbox" ||
      field.matches("button.fab-SelectToggle[aria-haspopup]") ||
      // Confirmed real (Wellfound's "Years of experience" — an OLDER
      // react-select version, class names "select__control"/"css-yk16xz-
      // control"): its search <input> carries none of the ARIA attributes
      // above at all (no role, no aria-haspopup) — newer react-select
      // versions do set role="combobox", which is exactly why that check
      // already existed, but it isn't universal across the library's own
      // history. react-select generates this exact "react-select-<id>-
      // input" id format internally regardless of version, so it's a more
      // reliable signal here than any ARIA attribute this particular
      // version happens to skip.
      /^react-select-.*-input$/.test(field.id)
    );
  }

  // Confirmed real, from a live screening-questions pass: "Please choose
  // the country in which you are located" and "Will you require sponsorship
  // if you join Remote?" are both react-select-style comboboxes whose
  // trigger IS an <input type="text">, not a <button> — so they were
  // getting swept into this function's plain-text scan too, alongside
  // scanAndFillGenericComboboxes's own button/role=combobox scan. Answering
  // them as free text (typing straight into that input) never actually
  // selects an option — the widget just discards it or leaves its own
  // dropdown open on an unmatched search string — so "Insert" looked like
  // it did nothing.
  //
  // Items are returned in the same {kind, ...} shape pendingClassificationItems
  // already uses (see maybeQueueFieldForClassification et al.) so this can
  // feed straight into the existing runQualificationAnswerPass /
  // renderQualificationAnswers, instead of a second parallel rendering path
  // — that pass already reads the resume server-side and, for kind
  // "combobox", already constrains the AI's answer to one of `options`
  // (answer-qualification-questions), which for comboboxes are gathered
  // eagerly below via the same gatherComboboxOptions used by the automatic
  // classification queue, rather than left for fillCustomCombobox to
  // discover only as a fallback once Insert is clicked.
  async function collectUnansweredQuestions(root) {
    const items = [];
    // Confirmed real, serious bug: this selector never included "select" at
    // all, so a plain native <select> screening question (e.g. RTX/Phenom's
    // "Are you a citizen of the United States?" — Yes/No, no matching
    // RADIO_MATCHERS category so fillScreeningSelect correctly declines it)
    // was invisible to this scan entirely. It's not a textarea/text input,
    // and it's not caught by the combobox loop below either (a plain
    // <select> has no role="combobox"/aria-haspopup) — "AI-fill remaining
    // questions" reported "No open-ended questions found" while real,
    // genuinely unanswered required questions sat right there on the page.
    const fields = deepQueryAll(root, "textarea, input[type='text'], select");
    for (const field of fields) {
      if (field.disabled) continue;
      // Same placeholder-option quirk handled elsewhere (setNativeValue's
      // caller, fillField): a <select> whose placeholder <option> has no
      // explicit value="" defaults .value to the option's own text, so
      // `field.value` alone can't tell "unanswered" from "answered" here.
      const isUnansweredSelect =
        field.tagName === "SELECT" &&
        PLACEHOLDER_OPTION_TEXT.test(normalize(field.selectedOptions?.[0]?.textContent || ""));
      if (field.value && !isUnansweredSelect) continue;
      // Already sitting in the automatic classification queue from this same
      // fill pass (maybeQueueFieldForClassification) — that queue chains
      // straight into runQualificationAnswerPass for anything it can't
      // place, same as this function does, so re-collecting it here would
      // just render a second, identical suggestion card. Confirmed real:
      // "Desired Salary" got suggested twice — once from the automatic
      // pass, once from clicking "AI-fill remaining questions" — because a
      // review-before-insert suggestion never sets field.value, so the
      // field still looked entirely untouched on the second scan.
      if (queuedFieldSignatures.has(fieldSignature(field))) continue;
      if (isComboboxField(field)) continue; // handled by the combobox scan below
      if (classify(field)) continue; // already handled deterministically
      // Recognized as a structured education/experience value (a GPA,
      // degree name, graduation year, job title, etc.) even if we didn't
      // have data to fill it — these want a specific short answer, not an
      // AI-generated essay, and were mis-answered as one before this check
      // existed (e.g. "Overall Result (GPA)" got a paragraph about
      // "strong academic foundation" instead of a number).
      if (classifyStructured(field, EDUCATION_FIELD_MATCHERS)) continue;
      if (classifyStructured(field, EXPERIENCE_FIELD_MATCHERS)) continue;
      // Confirmed real (CATS One): a masked "Date Available" field ended up
      // here too and got a free-text "Immediately" suggestion — a
      // reasonable phrase, not a valid value for a field expecting an
      // actual calendar date. See isDateShapedField's comment.
      if (isDateShapedField(field)) continue;
      // Same for a date split into Month/Day/Year boxes (Workday) — each
      // box would otherwise get its own free-text AI answer.
      if (segmentedDateInputs(field)) continue;

      const label = (
        labelForField(field) ||
        field.getAttribute("aria-label") ||
        field.getAttribute("placeholder") ||
        ""
      ).trim();
      // A select fillScreeningSelect already recognizes — gender/disability/
      // sensitive-self-id, or a RADIO_MATCHERS category like "former
      // employee of ..." — already got its own suggestion or "Recognized,
      // but no stored preference set yet" message during the main scan,
      // even when there was no data to fill. Re-listing it here as an
      // "AI can answer this" candidate would just be a duplicate suggestion
      // for the exact same question.
      if (field.tagName === "SELECT") {
        const normalizedLabel = normalize(label);
        if (
          isGenderIdentityQuestion(normalizedLabel) ||
          isDisabilityQuestion(normalizedLabel) ||
          isSensitiveSelfIdQuestion(normalizedLabel) ||
          isReferralSourceQuestion(normalizedLabel) ||
          matchRadioQuestion(normalizedLabel)
        ) {
          continue;
        }
      }
      // Too short to plausibly be a real question — avoids scooping up
      // stray unlabeled/cosmetic fields as if they were screening questions.
      // Too long is rejected too: a real question is never this long, so
      // it's almost certainly an over-broad label capture (a container that
      // swept up unrelated surrounding text, e.g. a full legal notice) —
      // sending that to AI as a "question" wastes tokens and, worse, its
      // sheer bulk makes an accidental keyword collision with a sensitive
      // category (ethnicity, disability, ...) far more likely than a real
      // short question would ever produce.
      if (label.length < 10 || label.length > MAX_QUESTION_LABEL_LENGTH) continue;

      // options is what lets the AI actually pick a valid answer for a
      // select (runQualificationAnswerPass sends it straight through to the
      // backend) — renderQualificationAnswers already knew how to insert
      // into a SELECT correctly, it just never received one from here.
      const options = field.tagName === "SELECT"
        ? Array.from(field.options).map((o) => o.textContent.trim()).filter((t) => t && !PLACEHOLDER_OPTION_TEXT.test(normalize(t)))
        : undefined;
      items.push({
        kind: "field",
        field,
        questionText: label,
        fieldType: field.tagName === "SELECT" ? "select" : field.type || "text",
        options,
      });
    }

    const comboButtons = deepQueryAll(
      root,
      'button[aria-haspopup="listbox"], [role="combobox"], button.fab-SelectToggle[aria-haspopup], input[id^="react-select-"][id$="-input"]',
    );
    for (const button of comboButtons) {
      if (button.disabled) continue;
      const signature = fieldSignature(button);
      // Already sitting in the other AI queue (runClassificationPass) —
      // this is a general catch-all for whatever's left, not a duplicate
      // attempt at something already queued there. Deliberately NOT gated
      // on attemptedSignatures the way the plain-field scan is above: for
      // comboboxes, scanAndFillGenericComboboxes marks a signature
      // "attempted" the moment it TRIES a deterministic Yes/No fill, even
      // if that fill then fails to find a matching option — confirmed real
      // (the exact bug this whole feature exists to fix): "Will you
      // require sponsorship" got marked attempted, failed to match "Yes"
      // against whatever actually renders, and would otherwise never get a
      // second, AI-assisted try.
      if (queuedFieldSignatures.has(signature)) continue;

      const currentText = comboboxDisplayText(button);
      if (currentText && !PLACEHOLDER_OPTION_TEXT.test(currentText)) continue; // already answered

      const label = (labelForField(button) || button.getAttribute("aria-label") || "").trim();
      if (label.length < 10 || label.length > MAX_QUESTION_LABEL_LENGTH) continue;

      // Same guard scanAndFillGenericComboboxes already applies before ever
      // touching one of these — demographic self-ID questions (ethnicity,
      // disability, gender identity, sexual orientation, transgender
      // status) are never sent to AI, only flagged for the candidate to
      // answer directly. Confirmed real gap without this: "What is your
      // Race/Ethnicity?" was reaching gatherComboboxOptions from this scan
      // even though the automatic pass had already correctly left it alone.
      const normalizedLabel = normalize(label);
      if (
        isSensitiveSelfIdQuestion(normalizedLabel) ||
        isGenderIdentityQuestion(normalizedLabel) ||
        isDisabilityQuestion(normalizedLabel) ||
        isCountryQuestion(normalizedLabel) ||
        isPhoneDeviceTypeQuestion(normalizedLabel) ||
        isCurrentLocationQuestion(normalizedLabel) ||
        isReferralSourceQuestion(normalizedLabel) ||
        isCitizenshipQuestion(normalizedLabel)
      ) continue;

      const options = await gatherComboboxOptions(button);
      items.push({ kind: "combobox", button, questionText: label, fieldType: "combobox", options });
    }

    // Confirmed real, same bug class as the missing "select" case above:
    // this never scanned radio/checkbox GROUPS at all, so a question like
    // "If you are under 18 years of age, can you provide required proof of
    // your eligibility to work?" — deliberately excluded from the
    // atLeast18-style matcher (it's a conditional/hypothetical question,
    // not a plain age check) and correctly queued into
    // pendingClassificationItems by scanAndFillRadioGroups during the main
    // scan — was invisible to "AI-fill remaining questions" ever
    // discovering it independently. queuedRadioGroupNames/
    // queuedCheckboxGroupNames (shared with the main scan) prevent
    // re-collecting one already sitting in that queue as a duplicate card.
    const radioGroups = collectRadioGroups(root);
    for (const [name, groupRadios] of radioGroups) {
      if (queuedRadioGroupNames.has(name)) continue;
      if (groupRadios.some(isRadioChecked)) continue; // already answered
      const rawQuestionText = groupQuestionText(groupRadios);
      if (rawQuestionText.length < 10 || rawQuestionText.length > MAX_QUESTION_LABEL_LENGTH) continue;
      const normalizedQuestion = normalize(rawQuestionText);
      if (
        isGenderIdentityQuestion(normalizedQuestion) ||
        isDisabilityQuestion(normalizedQuestion) ||
        isSensitiveSelfIdQuestion(normalizedQuestion) ||
        matchRadioQuestion(normalizedQuestion)
      ) {
        continue; // Already got its own suggestion/"no stored preference" message during the main scan.
      }
      const options = groupRadios.map((r) => (labelForField(r) || r.value || "").trim()).filter(Boolean);
      items.push({ kind: "radioGroup", radios: groupRadios, questionText: rawQuestionText, fieldType: "radio", options });
    }

    const checkboxes = deepQueryAll(root, 'input[type="checkbox"]');
    const checkboxGroups = new Map();
    for (const box of checkboxes) {
      if (box.disabled) continue;
      const fieldsetEl = questionFieldsetFor(box);
      if (!fieldsetEl) continue;
      if (!checkboxGroups.has(fieldsetEl)) checkboxGroups.set(fieldsetEl, []);
      checkboxGroups.get(fieldsetEl).push(box);
    }
    for (const [fieldsetEl, groupBoxes] of checkboxGroups) {
      if (groupBoxes.length < 2) continue; // A lone checkbox isn't a grouped question — see scanAndFillCheckboxGroups.
      const legend = fieldsetEl.querySelector("legend");
      const rawQuestionText = (legend?.textContent || "").trim();
      const name = legend?.querySelector("[id]")?.id || legend?.id || groupBoxes[0].id;
      if (!name || queuedCheckboxGroupNames.has(name)) continue;
      if (groupBoxes.some((b) => b.checked)) continue;
      if (rawQuestionText.length < 10 || rawQuestionText.length > MAX_QUESTION_LABEL_LENGTH) continue;
      const normalizedQuestion = normalize(rawQuestionText);
      if (isSensitiveSelfIdQuestion(normalizedQuestion) || matchRadioQuestion(normalizedQuestion)) continue;
      const options = groupBoxes.map((b) => (labelForField(b) || b.value || "").trim()).filter(Boolean);
      items.push({ kind: "checkboxGroup", boxes: groupBoxes, questionText: rawQuestionText, fieldType: "checkbox", options });
    }

    return items;
  }

  // A second AI-fill click while one is still running is ignored — it used
  // to start a parallel scan (duplicate AI requests and suggestion cards).
  let aiFillRunning = false;
  async function handleAiFillClick() {
    if (aiFillRunning) return;
    // An explicit AI-fill click lifts a previous Stop/Pause.
    if (fillControl.stopped || fillControl.paused) setFillControl({ stopped: false, paused: false }, { relay: false });
    aiFillRunning = true;
    setBusy("ai", true);
    try {
      showAiStatus("Scanning for unanswered questions...");
      const items = await collectUnansweredQuestions(document);
      if (items.length === 0) {
        showAiStatus("No open-ended questions found to answer.");
        return;
      }
      await fillCheckpoint();
      await runQualificationAnswerPass(items);
    } catch (error) {
      if (error !== FILL_STOPPED) throw error;
      console.log("[DsAutoapply] AI-fill stopped by the user");
    } finally {
      aiFillRunning = false;
      setBusy("ai", false);
    }
  }

  // Relays a suggestion this (non-top) frame generated to the top frame's
  // sidebar for display, since there's no local sidebar to render into
  // here (see injectSidebar's top-frame-only guard). onInsert is kept
  // LOCALLY, never serialized — it's a closure over a live DOM
  // element/button only this frame can reference. When the candidate
  // clicks Insert on the top frame's card, a remote-insert-request message
  // comes back here with just the id (see the message listener below), and
  // this frame looks up and runs the real callback itself.
  function sendRemoteSuggestion(questionText, previewText, editable, onInsert) {
    const id = `${Date.now()}-${remoteSuggestionIdCounter++}`;
    pendingRemoteInserts.set(id, onInsert);
    window.top.postMessage(
      { source: "dsautoapply-extension", type: "remote-suggestion", id, questionText, previewText, editable },
      "*"
    );
  }

  // Renders one review-before-insert suggestion card — locally, if this IS
  // the top frame (where the sidebar lives), or relayed to it otherwise.
  // Replaces what used to be near-identical ad-hoc card-creation code
  // copy-pasted at every call site (stored-value suggestions, classified
  // fields, radio/checkbox/button-toggle groups, comboboxes, the resume-
  // reading qualification pass) — one shared renderer, one place the
  // remote bridge needs to be wired in.
  //
  // `editable`: true shows an editable textarea seeded with previewText,
  // and onInsert receives whatever's actually in it at click-time; false
  // shows a plain preview line and onInsert takes no argument (the value's
  // already baked in via closure — e.g. a stored gender/disability value).
  // onInsert is responsible for calling recordResult itself once done — the
  // right DOM action varies far too much by field shape (setNativeValue,
  // fillCustomCombobox, setNativeChecked, a plain click...) to have one
  // shared strategy here. Always awaited (harmless even if onInsert isn't
  // actually async) so the card stays visible until the action finishes,
  // not just until it starts.
  // Directly fills instead of rendering a review-before-insert card, per
  // explicit instruction: every category that used to wait for a manual
  // "Insert" click (stored EEO/profile data, AI-guessed answers, best-
  // effort date guesses) now inserts immediately. Kept as the single choke
  // point every one of those ~20 call sites already went through, so this
  // one change covers all of them without touching each call site — the
  // surrounding "Suggested ... review above and click Insert" recordResult
  // calls those sites still make are now suppressed in recordResultLocal
  // instead (see its own comment), since the real "filled" outcome from
  // this auto-invoke already supersedes them before those lines even run.
  function showSuggestionCard(questionText, previewText, editable, onInsert) {
    if (window.self !== window.top) {
      sendRemoteSuggestion(questionText, previewText, editable, onInsert);
      return;
    }
    if (editable) {
      if (previewText) onInsert(previewText);
    } else {
      onInsert();
    }
  }

  // Bridges BOTH directions of the remote-suggestion flow over postMessage
  // (works regardless of whether the iframe happens to be same- or
  // cross-origin, same reasoning as every other cross-frame message in this
  // file): a non-top frame's remote-field-result/remote-ai-status/
  // remote-suggestion arriving here (only acted on in the top frame, where
  // the real sidebar lives), and a remote-insert-request arriving back at
  // whichever frame originated a suggestion (only acted on in non-top
  // frames, since only they hold the real callback).
  window.addEventListener("message", (event) => {
    if (event.data?.source !== "dsautoapply-extension") return;

    if (window.self === window.top) {
      if (event.data.type === "remote-field-result") {
        recordResultLocal(event.data.status, event.data.label, event.data.detail);
      } else if (event.data.type === "remote-ai-status") {
        showAiStatus(event.data.text);
      } else if (event.data.type === "remote-busy") {
        setBusy(event.data.kind === "ai" ? "ai" : "fill", !!event.data.on);
      } else if (event.data.type === "remote-suggestion") {
        const { id, questionText, previewText, editable } = event.data;
        remoteSuggestionSources.set(id, event.source);
        showSuggestionCard(questionText, previewText, editable, (finalValue) => {
          remoteSuggestionSources.get(id)?.postMessage(
            { source: "dsautoapply-extension", type: "remote-insert-request", id, finalValue },
            "*"
          );
          remoteSuggestionSources.delete(id);
        });
      } else if (event.data.type === "remote-resume-prompt") {
        showManualResumePromptLocal(event.data.resumeFileUrl);
      } else if (event.data.type === "remote-new-fields-prompt") {
        showNewFieldsPrompt();
      } else if (event.data.type === "remote-reset-results") {
        resetDisplayLocal();
      }
    } else if (event.data.type === "remote-insert-request") {
      const onInsert = pendingRemoteInserts.get(event.data.id);
      pendingRemoteInserts.delete(event.data.id);
      onInsert?.(event.data.finalValue);
    } else if (event.data.type === "remote-request-resend") {
      // The top frame is telling us it's ready now — replay everything
      // ever recorded here, in case our very first send(s) went out before
      // its listener existed. recordResult (not postMessage directly) so a
      // genuinely NEW result recorded after this point still also pushes
      // into localResultHistory correctly for any later resend request.
      for (const { status, label, detail } of localResultHistory) {
        window.top.postMessage({ source: "dsautoapply-extension", type: "remote-field-result", status, label, detail }, "*");
      }
    } else if (event.data.type === "remote-fill-control") {
      setFillControl(event.data.change || {});
    } else if (event.data.type === "remote-trigger-fill") {
      manualFill(document);
    } else if (event.data.type === "remote-trigger-ai-fill") {
      handleAiFillClick();
    }
  });

  // Confirmed real gap: since the sidebar UI only ever lives in the top
  // frame now, its own "Fill this application"/"AI-fill remaining
  // questions" buttons would otherwise only ever scan the TOP frame's own
  // document — for a page like BambooHR, where the real form is entirely
  // inside an iframe, clicking them would silently do nothing at all. The
  // popup's TRIGGER_FILL already reaches every frame (it's relayed through
  // chrome.tabs.sendMessage by the background), but a content script can't
  // call that API itself without first learning its own tabId — simplest
  // fix is the same postMessage broadcast already used elsewhere in this
  // file: tell every child iframe directly, no background round-trip
  // needed.
  function triggerEverywhere(type) {
    if (type === "remote-trigger-fill") manualFill(document);
    else handleAiFillClick();
    for (const iframe of document.querySelectorAll("iframe")) {
      try {
        iframe.contentWindow?.postMessage({ source: "dsautoapply-extension", type }, "*");
      } catch {
        // Cross-origin iframe whose contentWindow rejected the call — this
        // frame's own fields (if any) already got handled above regardless.
      }
    }
  }

  // Review-before-insert card sourced directly from stored profile data
  // (not AI) — used for things like gender identity, where we have an
  // actual answer the candidate already gave us elsewhere, so there's no
  // reasoning step and no network round-trip, just "here's what you told
  // us, insert it if it's right for this question's wording."
  function renderStoredValueSuggestion(questionText, suggestedText, onInsert) {
    showSuggestionCard(questionText, `Suggested answer (from your profile): ${suggestedText}`, false, onInsert);
  }

  // Renders one review-before-insert card per classified item that we also
  // have real data to answer with. Recognized-but-no-data items (e.g. a
  // classified "willingToRelocate" question when that preference was never
  // set) are silently skipped here — same principle as the rest of the
  // file: never insert a guess, only a value the user actually provided
  // somewhere (profile, resume, or Settings → Screening Questions).
  //
  // Anything still unrecognized after this fixed-category pass is
  // returned as `unresolved` — not dropped — so the caller can hand it to
  // the broader qualification-answering AI pass instead.
  function renderClassifiedSuggestions(items, classifications) {
    let addedCount = 0;
    const unresolved = [];

    items.forEach((item, i) => {
      refreshItemElements(item);
      // The built-in screening rules win over the AI's category — confirmed
      // real (Zipline's Greenhouse form): "authorized to work ... without
      // sponsorship in the future?" was answered Yes by the rule, then the AI
      // pass labelled it visaSponsorshipNeeded and overwrote it with No.
      const localMatcher = item.questionText ? matchRadioQuestion(normalize(item.questionText)) : null;
      const key = localMatcher && radioAnswerForKey(localMatcher.key, normalize(item.questionText)) !== null ? localMatcher.key : classifications[i];
      // A long question sent to be answered in full — see fillField's
      // LONG_QUESTION_PROFILE_KEYS check.
      if (item.answerOnly) {
        unresolved.push(item);
        return;
      }
      if (!key) {
        unresolved.push(item);
        return;
      }
      // The AI pass can label "Referrer's First Name" as firstName just like
      // the rules could — same guard (confirmed real: NYU Langone).
      if (CANDIDATE_IDENTITY_KEYS.includes(key) && isAboutAnotherPerson(normalize(item.questionText || ""))) {
        recordResult("skipped", item.questionText, "Asks for someone else's details (referrer/contact) — left for you");
        return;
      }

      if (item.kind === "field" && item.field.tagName === "SELECT" && radioAnswerForKey(key, item.questionText) !== null) {
        // A native <select> classified into a Yes/No screening category —
        // radio groups and comboboxes already handle these below; this is
        // the same treatment for the plain-select shape.
        const answer = radioAnswerForKey(key, item.questionText);
        const wanted = answer ? "yes" : "no";
        const option = Array.from(item.field.options).find((o) => {
          const label = normalize(o.textContent);
          return label === wanted || label.startsWith(wanted);
        });
        if (!option) return;
        showSuggestionCard(item.questionText, `Suggested answer: ${answer ? "Yes" : "No"}`, false, () => {
          item.field.value = option.value;
          item.field.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
          recordResult("filled", item.questionText, `${answer ? "Yes" : "No"} (AI-classified, reviewed)`);
        });
        addedCount += 1;
        return;
      }

      if (item.kind === "field") {
        const value = key === "skills" ? skillsPreview().join(", ") : valueForKey(key);
        if (!value) return; // Recognized, but no stored data — a known category with genuinely nothing to answer with, not a candidate for resume-reading AI either.

        showSuggestionCard(item.questionText, value, true, async (finalValue) => {
          if (key === "skills") {
            await fillSkillsField(item.field);
            recordResult("filled", item.questionText, `${finalValue} (AI-classified, reviewed)`);
          } else if (item.field.tagName === "TEXTAREA") {
            typeCharacterByCharacter(item.field, fitTextToLimit(finalValue, characterLimitFor(item.field)));
            const kept = await enforceCharacterLimit(item.field);
            recordResult("filled", item.questionText, `${kept || finalValue} (AI-classified, reviewed)`);
          } else if (isMultiselectSearchBox(item.field)) {
            // Confirmed real (Analog Devices' Workday Education): "School or
            // University" / "Field of Study" are search-and-pick boxes —
            // setting the text only ran a search ("No Items.") and selected
            // nothing, while the sidebar said filled. Search, then pick; for
            // a school not in Workday's list, its own instructions say pick
            // "Other".
            const isSchool = /\b(school|university|college|institution)\b/.test(normalize(item.questionText));
            // Confirmed real (Caterpillar's Workday): an AI answer "+1" for
            // "Country / Territory Phone Code" searched "+1" and picked the
            // first hit, "Anguilla (+1)". A phone-code box always gets the
            // candidate's phone country by NAME, never the AI's code.
            const isPhoneCode = /country (\/ territory )?(phone )?code|phone country|dial(l)?ing code|calling code/i.test(item.questionText);
            const searchValue = isPhoneCode ? countryForPhoneSelector() : finalValue;
            const picked = await fillMultiselectSearch(item.field, [searchValue], item.questionText, { fallbackToOther: isSchool });
            recordResult(
              picked ? "filled" : "skipped",
              item.questionText,
              picked ? `${searchValue} (${isPhoneCode ? "from the phone number" : "AI-answered"}, picked from the list)` : `"${searchValue}" isn't in the list — please choose directly`,
            );
          } else {
            // Confirmed real, serious (Mattel/SmartRecruiters): this used to
            // report "filled" unconditionally regardless of whether the
            // value actually stuck — setNativeValue already returns whether
            // it did (see its own comment), so use that instead of assuming.
            const filled = setNativeValue(item.field, finalValue);
            recordResult(filled ? "filled" : "skipped", item.questionText, filled ? `${finalValue} (AI-classified, reviewed)` : `Couldn't confirm "${finalValue}" was actually accepted — please check and fill directly`);
          }
        });
        addedCount += 1;
      } else if (item.kind === "radioGroup") {
        const answer = radioAnswerForKey(key, item.questionText);
        if (answer === null) return;

        const wantedText = answer ? "yes" : "no";
        const target = item.radios.find((r) => {
          const label = normalize(labelForField(r) || r.value || "");
          return label === wantedText || label.startsWith(wantedText);
        });
        if (!target) return;

        showSuggestionCard(item.questionText, `Suggested answer: ${answer ? "Yes" : "No"}`, false, () => {
          setNativeChecked(target);
          recordResult("filled", item.questionText, `${answer ? "Yes" : "No"} (AI-classified, reviewed)`);
        });
        addedCount += 1;
      } else if (item.kind === "buttonToggleGroup") {
        const answer = radioAnswerForKey(key, item.questionText);
        if (answer === null) return;

        const wantedWord = answer ? "yes" : "no";
        const target = item.buttons.find((b) => normalize(b.textContent || "") === wantedWord);
        if (!target) return;

        showSuggestionCard(item.questionText, `Suggested answer: ${answer ? "Yes" : "No"}`, false, () => {
          // Ashby's Yes/No buttons toggle OFF when the active one is clicked
          // again — leave an already-selected answer alone.
          if (target.getAttribute("aria-pressed") !== "true") target.click();
          recordResult("filled", item.questionText, `${answer ? "Yes" : "No"} (AI-classified, reviewed)`);
        });
        addedCount += 1;
      } else if (item.kind === "combobox") {
        // Two different kinds of "key" can come back here: boolean
        // screening categories (workAuthorized, visaSponsorshipNeeded,
        // workedHereBefore, atLeast18, ...), answered via radioAnswerForKey,
        // and value-lookup categories (addressCountry, location, firstName,
        // ...), answered via valueForKey. radioAnswerForKey already returns
        // null for any key it doesn't specifically handle, so trying it
        // first and falling back to valueForKey is safe. Confirmed real gap
        // without the fallback: classify-fields correctly identified
        // "Please choose the country..." as addressCountry, but this branch
        // only ever tried radioAnswerForKey — which returns null for
        // anything it doesn't recognize — so the suggestion silently
        // vanished no matter how correct the upstream classification was.
        const boolAnswer = radioAnswerForKey(key, item.questionText);
        const wantedText =
          boolAnswer !== null
            ? boolAnswer
              ? "Yes"
              : "No"
            : key === "skills"
              ? skillsPreview().join(", ")
              : valueForKey(key);
        if (!wantedText) return;

        showSuggestionCard(item.questionText, `Suggested answer: ${wantedText}`, false, async () => {
          const filled = await fillCustomCombobox(item.button, wantedText, item.questionText);
          recordResult(filled ? "filled" : "skipped", item.questionText, filled ? `${wantedText} (AI-classified, reviewed)` : "Couldn't find a matching option");
        });
        addedCount += 1;
      }
    });

    return { addedCount, unresolved };
  }

  // Batched AI-classification fallback for fields/radio-groups the fast
  // deterministic matchers couldn't identify — sends only a lightweight
  // {label, type, options} list (no raw HTML, no PII beyond the form's own
  // question text) and only ever surfaces a review-before-insert suggestion,
  // never auto-filling. Runs once per fill pass (page load, or an explicit
  // "Fill this application"/popup click), not per field.
  async function runClassificationPass() {
    if (pendingClassificationItems.length === 0) return;

    const items = pendingClassificationItems;
    pendingClassificationItems = [];

    showAiStatus(`Checking ${items.length} unrecognized field(s) with AI...`);

    const response = await sendMessage({
      type: "API_FETCH",
      path: "/api/v1/extension/classify-fields",
      options: {
        method: "POST",
        body: JSON.stringify({
          fields: items.map((item) => ({
            label: item.questionText,
            type: item.fieldType,
            options: item.options,
          })),
        }),
      },
    });

    if (!response?.ok) {
      console.warn("[DsAutoapply] classify-fields failed:", response);
      // Confirmed real: generating a new extension token (Consultant app's
      // Extension page) silently revokes whatever token this tab already
      // has cached — every subsequent AI call then 401s, which used to show
      // nothing here at all (an empty status looks identical to "nothing to
      // do" — no sign anything's actually wrong). A 401 specifically means
      // the token itself is stale, not that the AI/network failed, so it
      // gets its own actionable message instead of silence or the generic
      // "couldn't reach" wording used for real connectivity failures below.
      showAiStatus(response?.status === 401 ? "Extension disconnected — generate a new token and reconnect (see Settings)." : "");
      return;
    }

    const classifications = response.data?.classifications || [];
    const { addedCount, unresolved } = renderClassifiedSuggestions(items, classifications);
    showAiStatus(
      addedCount > 0
        ? `AI auto-filled ${addedCount} answer(s) — check the results list below.`
        : ""
    );

    // Still-unrecognized items (not one of the fixed personal-info/screening
    // categories) need the broader qualification-answering pass, which
    // reasons over the resume/profile. Only genuine paragraph-style
    // questions ("Why are you interested in this role?", a cover-letter-
    // style textarea) go into the on-demand Suggest list — everything else
    // (Yes/No dropdowns, security-clearance/consent selects, short text
    // answers) is auto-answered immediately, same as before the Suggest
    // list existed, since those are single-choice/short lookups a wrong
    // guess is cheap to notice and fix, not worth an extra click for.
    const paragraphItems = unresolved.filter(isParagraphQuestion);
    const immediateItems = unresolved.filter((item) => !isParagraphQuestion(item));
    if (immediateItems.length > 0) await runQualificationAnswerPass(immediateItems);
    if (paragraphItems.length === 0) return;
    if (window.self === window.top) registerSuggestableQuestions(paragraphItems);
    else await runQualificationAnswerPass(paragraphItems);
  }

  // A genuine "write a few sentences" question — a plain <textarea> is the
  // one widget shape that's reliably long-form; every other shape (select,
  // combobox, radio/checkbox group, single-line text input) is answered
  // with a short pick, not composed prose.
  function isParagraphQuestion(item) {
    return item.kind === "field" && item.fieldType === "textarea";
  }

  // ---- On-demand "Suggest" list --------------------------------------
  const suggestRows = new Map(); // normalized question text -> { item, state, note }

  function registerSuggestableQuestions(items) {
    for (const item of items || []) {
      const key = normalize(item.questionText || "").slice(0, 200);
      if (!key || suggestRows.has(key)) continue;
      suggestRows.set(key, { item, state: "idle", note: "" });
    }
    renderSuggestList();
  }

  // Whether the question already holds an answer (filled by the extension,
  // the site, or the user) — Suggest never overwrites one.
  function suggestItemAlreadyAnswered(item) {
    if (item.kind === "radioGroup") return item.radios.some(isRadioChecked);
    if (item.kind === "checkboxGroup") return item.boxes.some((b) => b.checked);
    if (item.kind === "buttonToggleGroup") return item.buttons.some((b) => b.getAttribute("aria-pressed") === "true");
    if (item.kind === "field") {
      if (item.field.tagName === "SELECT") return Boolean(item.field.value) && !PLACEHOLDER_OPTION_TEXT.test(normalize(item.field.selectedOptions?.[0]?.textContent || ""));
      return Boolean((item.field.value || "").trim());
    }
    return false;
  }

  function renderSuggestList() {
    if (window.self !== window.top) return;
    injectSidebar();
    const host = sidebarShadow?.querySelector("#dsautoapply-suggest-list");
    if (!host) return;
    host.textContent = "";
    if (suggestRows.size === 0) return;

    const heading = document.createElement("div");
    heading.className = "suggest-heading";
    heading.textContent = "Needs an answer — use Suggest once the rest is filled";
    host.appendChild(heading);

    for (const [key, row] of suggestRows) {
      const wrap = document.createElement("div");
      wrap.className = "suggest-row";

      const text = document.createElement("div");
      text.className = "suggest-text";
      const label = document.createElement("div");
      label.className = "suggest-label";
      const question = (row.item.questionText || "").trim();
      label.textContent = question.length > 110 ? `${question.slice(0, 107)}...` : question;
      text.appendChild(label);
      if (row.note) {
        const note = document.createElement("div");
        note.className = "suggest-note";
        note.textContent = row.note;
        text.appendChild(note);
      }

      const button = document.createElement("button");
      button.className = "suggest-btn";
      button.textContent = row.state === "busy" ? "Thinking..." : "Suggest";
      button.disabled = row.state === "busy";
      button.addEventListener("click", async () => {
        if (row.state === "busy") return;
        if (suggestItemAlreadyAnswered(row.item)) {
          suggestRows.delete(key);
          renderSuggestList();
          return;
        }
        row.state = "busy";
        row.note = "";
        renderSuggestList();
        const added = await runQualificationAnswerPass([row.item]);
        if (added > 0) {
          suggestRows.delete(key);
        } else {
          row.state = "idle";
          row.note = added < 0 ? "Couldn't reach the AI — try again" : "Not enough in the resume or profile to suggest an answer";
        }
        renderSuggestList();
      });

      wrap.appendChild(text);
      wrap.appendChild(button);
      host.appendChild(wrap);
    }
  }

  // Renders one review-before-insert card per question the resume-reading
  // AI pass answered — covers any of the three item shapes (plain
  // field/select, native radio group, custom combobox button), always
  // editable before insert since this is a genuine judgment call, not a
  // simple lookup.
  // A React form (Ashby) can replace a field's DOM node while the AI is
  // still thinking — the element captured when the question was scanned is
  // then a detached copy, so typing into it (or clicking a button in it)
  // "succeeds" and is reported as filled while the page shows nothing.
  // Confirmed real: the "Why are you interested…" answer was recorded as
  // filled with the textarea on screen still empty. Re-resolves each element
  // to its live twin (same id/name, or the same slot inside the same
  // data-field-path entry) right before it's used.
  function liveEquivalent(el) {
    if (!el || el.isConnected) return el;
    const tag = el.tagName.toLowerCase();
    if (el.id) {
      const byId = document.getElementById(el.id);
      if (byId && byId.tagName === el.tagName) return byId;
    }
    if (el.name) {
      const byName = Array.from(document.getElementsByName(el.name)).filter((n) => n.tagName === el.tagName);
      if (byName.length === 1) return byName[0];
      const sameValue = byName.find((n) => n.value === el.value);
      if (sameValue) return sameValue;
    }
    const path = el.closest?.("[data-field-path]")?.getAttribute("data-field-path");
    if (path) {
      const liveEntry = document.querySelector(`[data-field-path="${CSS.escape(path)}"]`);
      if (liveEntry) {
        const sameTag = Array.from(liveEntry.querySelectorAll(tag));
        const sameText = sameTag.find((n) => (n.textContent || "").trim() && (n.textContent || "").trim() === (el.textContent || "").trim());
        return sameText || sameTag[0] || el;
      }
    }
    return el;
  }

  function refreshItemElements(item) {
    if (item.field) item.field = liveEquivalent(item.field);
    if (item.button) item.button = liveEquivalent(item.button);
    if (item.radios) item.radios = item.radios.map(liveEquivalent);
    if (item.boxes) item.boxes = item.boxes.map(liveEquivalent);
    if (item.buttons) item.buttons = item.buttons.map(liveEquivalent);
  }

  function renderQualificationAnswers(items, answers) {
    let addedCount = 0;

    items.forEach((item, i) => {
      refreshItemElements(item);
      const answer = answers[i];
      // Confirmed real (evlo.ai): "Are you currently a US government
      // employee...?" and "...able to obtain a DoD security clearance?" —
      // genuinely unanswerable from a resume, so the AI correctly returned
      // nothing rather than guessing. But this used to just `return` here
      // with no recordResult call at all, unlike every other skip path in
      // this file — the question vanished from the sidebar entirely (not
      // filled, not skipped, not in the Suggest list), leaving no sign it
      // still needed a manual answer.
      if (!answer) {
        recordResult("skipped", item.questionText, "AI couldn't find enough in the resume to answer this — please answer directly");
        return;
      }

      if (item.kind === "radioGroup" || item.kind === "checkboxGroup") {
        const boxes = item.kind === "radioGroup" ? item.radios : item.boxes;
        showSuggestionCard(item.questionText, `Suggested answer: ${answer}`, false, () => {
          const target = boxes.find((r) => normalize(labelForField(r) || r.value || "") === normalize(answer));
          if (target) {
            setNativeChecked(target);
            recordResult("filled", item.questionText, `${answer} (AI-answered from resume, reviewed)`);
          } else {
            recordResult("skipped", item.questionText, "Couldn't find a matching option");
          }
        });
      } else if (item.kind === "buttonToggleGroup") {
        showSuggestionCard(item.questionText, `Suggested answer: ${answer}`, false, () => {
          const target = item.buttons.find((b) => normalize(b.textContent || "") === normalize(answer));
          if (target) {
            if (target.getAttribute("aria-pressed") !== "true") target.click();
            recordResult("filled", item.questionText, `${answer} (AI-answered from resume, reviewed)`);
          } else {
            recordResult("skipped", item.questionText, "Couldn't find a matching option");
          }
        });
      } else {
        // "field" (text/select) and "combobox" both get an editable box —
        // for combobox specifically, the real options only render once
        // opened, so fillCustomCombobox does its own matching at insert
        // time against whatever actually appears.
        showSuggestionCard(item.questionText, answer, true, async (finalValue) => {
          if (item.kind === "combobox") {
            const filled = await fillCustomCombobox(item.button, finalValue, item.questionText);
            recordResult(filled ? "filled" : "skipped", item.questionText, filled ? `${finalValue} (AI-answered from resume, reviewed)` : "Couldn't find a matching option");
          } else if (item.field.tagName === "SELECT") {
            const option = Array.from(item.field.options).find((o) => o.textContent.trim() === finalValue);
            if (option) {
              item.field.value = option.value;
              item.field.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
              // Confirmed real (Johns Hopkins APL's iCIMS form): a select
              // the site never pre-filled server-side ("Did you
              // graduate?", unlike Country/State which arrive with
              // selected="selected" from its own resume parser) was seen
              // reverting to unselected sometime after being set purely
              // client-side — reported "filled" regardless, giving no
              // indication the value hadn't actually stuck. A short
              // settle delay before checking catches an IMMEDIATE revert
              // (a slower one, minutes later, isn't something a one-time
              // check here can ever catch — that's a real limitation of
              // this site's own re-validation behavior, not something
              // fixable from an insert-time check alone).
              await new Promise((resolve) => setTimeout(resolve, 150));
              if (item.field.value === option.value) {
                recordResult("filled", item.questionText, `${finalValue} (AI-answered from resume, reviewed)`);
              } else {
                recordResult("skipped", item.questionText, "Selected, but the page reverted it — please set it manually");
              }
            } else {
              recordResult("skipped", item.questionText, "Couldn't find a matching option");
            }
          } else if (item.field.tagName === "TEXTAREA") {
            // Cut to the box's limit first (maxlength / stated limit), and
            // again after typing if the page only states it then.
            let fittedValue = fitTextToLimit(finalValue, characterLimitFor(item.field));
            typeCharacterByCharacter(item.field, fittedValue);
            // Only report success once the box actually holds the text — a
            // controlled React textarea can drop typed input, and the
            // sidebar used to say "filled" regardless.
            await new Promise((resolve) => setTimeout(resolve, 200));
            if ((item.field.value || "").trim() !== fittedValue.trim()) {
              setNativeValue(item.field, fittedValue);
              await new Promise((resolve) => setTimeout(resolve, 200));
            }
            if ((item.field.value || "").trim() === fittedValue.trim()) fittedValue = await enforceCharacterLimit(item.field);
            if ((item.field.value || "").trim() && (item.field.value || "").trim() === fittedValue.trim()) {
              recordResult("filled", item.questionText, `${fittedValue} (AI-answered from resume, reviewed)`);
            } else {
              recordResult("skipped", item.questionText, "The page didn't keep the answer — please type or paste it in directly");
            }
          } else if (isMultiselectSearchBox(item.field)) {
            // Confirmed real (Analog Devices' Workday Education): "School or
            // University" / "Field of Study" are search-and-pick boxes —
            // setting the text only ran a search ("No Items.") and selected
            // nothing, while the sidebar said filled. Search, then pick; for
            // a school not in Workday's list, its own instructions say pick
            // "Other".
            const isSchool = /\b(school|university|college|institution)\b/.test(normalize(item.questionText));
            // Confirmed real (Caterpillar's Workday): an AI answer "+1" for
            // "Country / Territory Phone Code" searched "+1" and picked the
            // first hit, "Anguilla (+1)". A phone-code box always gets the
            // candidate's phone country by NAME, never the AI's code.
            const isPhoneCode = /country (\/ territory )?(phone )?code|phone country|dial(l)?ing code|calling code/i.test(item.questionText);
            const searchValue = isPhoneCode ? countryForPhoneSelector() : finalValue;
            const picked = await fillMultiselectSearch(item.field, [searchValue], item.questionText, { fallbackToOther: isSchool });
            recordResult(
              picked ? "filled" : "skipped",
              item.questionText,
              picked ? `${searchValue} (${isPhoneCode ? "from the phone number" : "AI-answered"}, picked from the list)` : `"${searchValue}" isn't in the list — please choose directly`,
            );
          } else {
            // Confirmed real, serious (Mattel/SmartRecruiters): this used to
            // report "filled" unconditionally regardless of whether the
            // value actually stuck — setNativeValue already returns whether
            // it did (see its own comment), so use that instead of assuming.
            let filled = setNativeValue(item.field, finalValue);
            // Confirmed real (Bose's Workday compensation box): the value read
            // back fine right after the set, then the page cleared it — the
            // sidebar said filled, the box was empty. Look again a moment
            // later; if it was wiped, type it like a person and check again.
            if (filled) {
              await new Promise((resolve) => setTimeout(resolve, 400));
              if (!(item.field.value || "").trim()) {
                typeCharacterByCharacter(item.field, finalValue);
                await new Promise((resolve) => setTimeout(resolve, 400));
                filled = (item.field.value || "").trim() === finalValue.trim();
              }
            }
            recordResult(filled ? "filled" : "skipped", item.questionText, filled ? `${finalValue} (AI-answered from resume, reviewed)` : `Couldn't confirm "${finalValue}" was actually accepted — please check and fill directly`);
          }
        });
      }

      addedCount += 1;
    });

    return addedCount;
  }

  // Broader fallback for anything the fixed-category classifier (classify-
  // fields) couldn't place — reads the candidate's actual resume/profile
  // (server-side, in the backend controller) to answer questions like "Do
  // you have 2+ years of Java experience?" that no keyword list could
  // anticipate. Covers any of the three item shapes uniformly; always
  // review-before-insert, same as every other AI-sourced value in this file.
  // Returns how many answers were added, or -1 when the AI couldn't be
  // reached at all (so the on-demand Suggest button can say which it was).
  async function runQualificationAnswerPass(unresolvedItems) {
    if (!unresolvedItems || unresolvedItems.length === 0) return 0;
    if (!pendingHandoff?.candidateId) return -1;

    showAiStatus(`Reading the candidate's resume to answer ${unresolvedItems.length} more question(s)...`);

    // Lets the AI ground a "why are you interested in this role?" answer in
    // what the posting actually says (title, description, listed skills).
    const jobDescription = ((await getJobDescriptionText()) || "").slice(0, 1500);

    const response = await sendMessage({
      type: "API_FETCH",
      path: "/api/v1/extension/answer-qualification-questions",
      options: {
        method: "POST",
        body: JSON.stringify({
          candidateId: pendingHandoff.candidateId,
          jobTitle: pendingHandoff?.jobTitle,
          company: pendingHandoff?.companyName,
          jobDescription,
          // Resume text first, the candidate's profile fields second (the
          // Backend adds those itself) — see answerQualificationQuestions.
          resumeText: (resumeRawText || "").slice(0, 6000),
          questions: unresolvedItems.map((item) => ({
            questionText: item.questionText,
            options: item.options,
          })),
        }),
      },
    });

    if (!response?.ok) {
      console.warn("[DsAutoapply] answer-qualification-questions failed:", response);
      // A 401 here means the extension's own token is stale (see the
      // matching comment in runClassificationPass) — not a network/AI
      // problem, so it gets a distinct, actionable message instead of
      // lumping it in with a genuine connectivity failure.
      showAiStatus(
        response?.status === 401
          ? "Extension disconnected — generate a new token and reconnect (see Settings)."
          : response?.status === 429
            ? "AI rate limit reached — try again later."
            : "Couldn't reach AI for the remaining question(s).",
      );
      return -1;
    }

    const answers = response.data?.answers || [];
    const addedCount = renderQualificationAnswers(unresolvedItems, answers);
    showAiStatus(
      addedCount > 0
        ? `AI auto-filled ${addedCount} more answer(s) — check the results list below.`
        : "AI couldn't find enough on your resume to answer the remaining question(s)."
    );
    return addedCount;
  }

  // EDUCATION_FIELD_MATCHERS/CERTIFICATION_FIELD_MATCHERS/WEBSITE_FIELD_MATCHERS
  // (defined above) read entries by exact property
  // name (entryData[key] in fillRepeatedEntries) — this reshapes our raw
  // Candidate.education/certifications fields into the property names those
  // matchers already expect, rather than touching the matcher lists
  // themselves. `experience` needs no reshaping — its field names already
  // match (title/company/location/startDate/endDate/description).
  function adaptCandidateProfile(candidate) {
    return {
      ...candidate,
      // Confirmed real (Workday "Role Description" — "no data on file"): a
      // job's bullet points live in `achievements` (what the Consultant app
      // displays); `description` is a separate, often-empty free-text
      // field. Fall back to the bullets so a description field gets the
      // candidate's real duties instead of being left blank.
      experience: (candidate.experience || []).map((e) => ({
        ...e,
        description:
          (e.description || "").trim() ||
          (Array.isArray(e.achievements) && e.achievements.length
            ? e.achievements.filter(Boolean).map((a) => `• ${a}`).join("\n")
            : e.description),
      })),
      education: (candidate.education || []).map((e) => ({
        institution: e.institution,
        degree: e.degree,
        field: e.fieldOfStudy,
        graduationYear: e.endDate ? new Date(e.endDate).getFullYear() : undefined,
        gpa: e.gpa,
        // Carried through for EDUCATION_FIELD_MATCHERS' startDate/endDate
        // keys (a plain "From"/"To" pair, distinct from graduationYear
        // above) — this reshaped object literal never passed these through
        // at all before, so they'd have always come back "no data on file"
        // regardless of the matcher recognizing the field correctly.
        startDate: e.startDate,
        endDate: e.endDate,
      })),
      certifications: (candidate.certifications || []).map((c) => ({
        name: c.name,
        issuer: c.issuer,
        date: c.issueDate,
        expiryDate: c.expiryDate,
        url: c.credentialUrl,
      })),
      websites: [candidate.linkedinUrl, candidate.githubUrl, candidate.portfolioUrl].filter(Boolean),
    };
  }

  // Fetches candidate profile + EEO data for candidateId, resolves the
  // resume (job-specific via pendingHandoff.resumeVersionId if set, else the
  // candidate's master resume), then injects the sidebar and runs the first
  // fill pass. Shared by both ways a candidateId can reach this tab: a real
  // "Apply" handoff from the Consultant app (init(), below), or a candidate
  // picked manually in the popup when no handoff exists at all (e.g. a job
  // opened by clicking through LinkedIn/the company's own listing directly,
  // where there was never a candidate identity attached to the click).
  // Confirmed real, serious (Mattel/SmartRecruiters): the popup's picked job
  // was a FORD job, so the "why are you interested" answer said "joining
  // Ford" and the Ford-tailored resume got attached — on a Mattel form.
  // Nothing flagged it. Warn (never block) when no significant word of the
  // job's company appears in the page's URL or title — ATS URLs almost
  // always carry the employer (".../MattelInc/...", "capitalone.wd1...",
  // "greenhouse.io/kkr"), so a miss is a strong hint the wrong job is picked.
  const COMPANY_FILLER_WORDS = new Set(["inc", "llc", "ltd", "corp", "corporation", "company", "co", "group", "the", "and", "plc", "limited", "holdings", "technologies", "motors"]);
  // The employer this application page actually belongs to, read from the
  // ATS URL conventions (SmartRecruiters ".../company/MattelInc/...",
  // Greenhouse/Lever/Ashby "/<slug>", Workday "<slug>.wd5.myworkdayjobs.com")
  // or the page's og:site_name. "MattelInc" -> "Mattel". null if unknown.
  function pageEmployerName() {
    const host = location.hostname.toLowerCase();
    const parts = location.pathname.split("/").filter(Boolean);
    let raw = null;
    if (host.endsWith("smartrecruiters.com")) {
      const i = parts.indexOf("company");
      raw = i !== -1 ? parts[i + 1] : parts[0];
    } else if (/(^|\.)greenhouse\.io$|jobs\.lever\.co$|jobs\.ashbyhq\.com$/.test(host)) {
      raw = parts[0];
    } else if (/\.myworkdayjobs\.com$/.test(host)) {
      raw = host.split(".")[0];
    }
    raw ||= document.querySelector('meta[property="og:site_name"]')?.content || null;
    if (!raw) return null;
    const words = decodeURIComponent(raw)
      .replace(/([a-z])([A-Z])/g, "$1 $2")
      .replace(/[-_+]+/g, " ")
      .split(/\s+/)
      .filter((w) => w && !COMPANY_FILLER_WORDS.has(w.toLowerCase()));
    const name = words.join(" ").trim();
    return name ? name.charAt(0).toUpperCase() + name.slice(1) : null;
  }

  // "Easy apply - Data Engineer, Mobile Game Analytics" -> the job title.
  function pageJobTitle() {
    const title = (document.title || "").replace(/^\s*(easy apply|apply( now)?|application|job application)\s*[-|:–]\s*/i, "").trim();
    return title || null;
  }

  // Confirmed real (Mattel): a recruiter can DELIBERATELY pick a job
  // tailored for another company (here, the Ford-optimized resume reused
  // for a Mattel application) — the resume choice is intentional, but the
  // answers must still name the company actually being applied to. On a
  // mismatch the page's own employer/title replace the picked job's, and
  // the picked job's description is no longer sent to the AI (it described
  // Ford's battery-manufacturing role). The resume version is untouched.
  function reconcileJobWithPage(handoff) {
    const companyName = handoff?.companyName;
    if (!companyName || handoff.jobMismatchChecked || window.self !== window.top) return;
    handoff.jobMismatchChecked = true;
    const pageText = `${location.hostname} ${location.pathname} ${document.title}`.toLowerCase().replace(/[^a-z0-9]/g, "");
    const words = normalize(companyName).split(" ").filter((w) => w.length >= 3 && !COMPANY_FILLER_WORDS.has(w));
    const compact = normalize(companyName).replace(/ /g, "");
    if (words.length === 0 || pageText.includes(compact) || words.some((w) => pageText.includes(w))) return;

    const pageCompany = pageEmployerName();
    handoff.jobMismatch = true;
    handoff.pickedCompanyName = companyName;
    handoff.companyName = pageCompany;
    handoff.jobTitle = pageJobTitle() || handoff.jobTitle;
    console.warn("[DsAutoapply] picked job is for", companyName, "but this page is", pageCompany || "(unknown employer)", "— answering for the page's company; resume unchanged");
    recordResult(
      "skipped",
      "Job check",
      pageCompany
        ? `The picked job is for "${companyName}", but this is a ${pageCompany} application — answers are written for ${pageCompany}. The attached resume is still the ${companyName} version you picked.`
        : `The picked job is for "${companyName}", but this page doesn't look like a ${companyName} application — answers won't name a company. The attached resume is still the ${companyName} version you picked.`,
    );
  }

  let mutationObserverStarted = false;
  async function loadCandidateContextAndFill(candidateId) {
    // Confirmed real, serious bug: the manual candidate picker's handoff
    // (FILL_FOR_CANDIDATE) carries jobId/resumeVersionId but never
    // companyName/jobTitle — and radioAnswerForKey('workedHereBefore')
    // returns null (no answer) the instant pendingHandoff.companyName is
    // missing, regardless of how complete profile.experience is. Every
    // "Have you been previously employed with us?" question came back
    // "Recognized, but no stored preference set yet" through this path,
    // even though the deterministic company-name check was fully able to
    // answer it. Backfilling from the job itself (now that the picker
    // resolved a specific jobId) fixes this the same way the real
    // Apply-flow handoff already works, since that one always had
    // companyName from the start.
    if (pendingHandoff?.jobId && !pendingHandoff.companyName) {
      const jobResult = await sendMessage({ type: "API_FETCH", path: `/api/v1/jobs/${pendingHandoff.jobId}` });
      console.log("[DsAutoapply] backfilling companyName/jobTitle from job for manual-picker handoff:", jobResult);
      // Confirmed real (Mattel/SmartRecruiters): pendingHandoff is a shared,
      // module-level variable — a second concurrent call into this same
      // function (e.g. two near-simultaneous loadCandidateContextAndFill
      // invocations) can reassign or clear it during this await, so it's no
      // longer safe to assume it's still the same object (or non-null at
      // all) once the request resolves. Re-checking here turned an uncaught
      // TypeError into a harmless no-op for whichever call lost the race.
      if (jobResult?.ok && pendingHandoff) {
        pendingHandoff.companyName = jobResult.data?.company;
        pendingHandoff.jobTitle = jobResult.data?.title;
      }
    }
    reconcileJobWithPage(pendingHandoff);

    const profileResult = await sendMessage({ type: "API_FETCH", path: `/api/v1/candidates/${candidateId}` });
    console.log("[DsAutoapply] candidate profile fetch result:", profileResult);
    if (!profileResult?.ok) {
      console.warn("[DsAutoapply] not connected or candidate fetch failed — stopping. Check the extension's Options page for a saved token.");
      return;
    }

    profile = profileResult.data ? adaptCandidateProfile(profileResult.data) : null;
    if (!profile) {
      console.warn("[DsAutoapply] candidate fetch succeeded but returned no data:", profileResult.data);
      return;
    }

    // Real, candidate opt-in EEO answers (CandidateEeoProfile). workAuthorized/
    // visaSponsorshipNeeded (via radioAnswerForKey) auto-fill directly, same
    // as any other known-good stored value. gender/disability/veteran status/
    // sexual orientation/LGBTQ (via isGenderIdentityQuestion/
    // isDisabilityQuestion/isSensitiveSelfIdQuestion) only ever suggest,
    // requiring the consultant's own "Insert" click. Race/ethnicity is the
    // one exception within isSensitiveSelfIdQuestion's otherwise-suggest-only
    // categories — user's explicit choice — and auto-fills directly too (see
    // isRaceOrEthnicityQuestion).
    const eeoResult = await sendMessage({ type: "API_FETCH", path: `/api/v1/candidates/${candidateId}/eeo` });
    console.log("[DsAutoapply] candidate EEO fetch result:", eeoResult);
    const eeo = eeoResult?.ok ? eeoResult.data || {} : {};
    eeoProfile = eeo;

    profile.gender = eeo.gender || undefined;
    jobPreferences = {
      workAuthorized: eeo.workAuthorized === "yes" ? true : eeo.workAuthorized === "no" ? false : undefined,
      visaSponsorshipNeeded:
        eeo.requiresSponsorship === "yes" ? true : eeo.requiresSponsorship === "no" ? false : undefined,
      // Candidate.openToRelocate (not EEO) — a real, consultant-set field
      // like any other candidate profile field, defaulting true only
      // because that's the schema's own default absent explicit review.
      willingToRelocate: typeof profile.openToRelocate === "boolean" ? profile.openToRelocate : undefined,
    };

    // Skills are needed broadly and early (the Skills field can appear on
    // the very first page), so fetched eagerly here — this also resolves
    // resumeFileUrl/resumeCoverLetter as a side effect (falling back to the
    // candidate's master resume when there's no job-specific
    // resumeVersionId, e.g. the manual-candidate-picker path below), but
    // attachResumeFile() still re-fetches fresh whenever an actual upload
    // field is found, in case this snapshot goes stale many pages later.
    await getResumeFileUrl();

    // Confirmed real (BambooHR): the actual application form is rendered
    // inside an <iframe>, invisible to a content script that only runs in
    // the top-level frame — manifest.json sets all_frames: true so this
    // runs (and can scan/fill) inside a matching iframe too, not just the
    // top page. Several approaches to the VISIBLE sidebar UI were tried and
    // discarded here (only the top frame shows one — but then an
    // iframe-hosted form's suggestions had nowhere to render at all; an
    // election between frames reporting field counts — but that chased one
    // race condition and one iframe-positioning edge case after another,
    // never fully converging). The sidebar now ALWAYS lives in the top
    // frame (injectSidebar no-ops in any other frame — see its own guard),
    // full stop, no election needed. A non-top frame that finds fillable
    // fields still scans/fills them locally exactly as before; its results
    // reach this sidebar via the remote-suggestion/remote-field-result
    // postMessage bridge (see sendRemoteRecord / sendRemoteSuggestion and
    // the message listener near injectSidebar) instead of trying to render
    // a second copy of the UI inside the iframe's own layout.
    if (window.self === window.top) injectSidebar();
    scanAndFill(document);

    // SPA/multi-step ATS forms (Workday included) render new fields after
    // the initial load, as you move between steps. We deliberately do NOT
    // auto-fill those in the background anymore — every version of that
    // (immediate, debounced, signature-tracked) still ended up interfering
    // with real clicks on Sign In/Create Account/Save & Continue, because
    // these SPAs often recreate the same field as a fresh DOM node (with a
    // fresh auto-generated id, in some cases) on their own re-renders,
    // which looks identical to "a genuinely new field" from the outside.
    // Fighting that arms race wasn't worth the risk of silently breaking
    // page functionality. Instead: only fill on page load and on an
    // explicit "Fill this application" click (sidebar or popup) — this
    // observer just detects new fields and prompts you to click again,
    // it never touches the DOM itself. Guarded so a second call into this
    // function (e.g. the manual candidate picker used after the automatic
    // handoff path already ran) doesn't attach a duplicate observer.
    if (mutationObserverStarted) return;
    mutationObserverStarted = true;
    let promptTimer = null;
    const observer = new MutationObserver((mutations) => {
      // Ignore mutations caused by our own fill pass (e.g. clicking "Add
      // Education" to reveal a repeated entry) — see fillInProgress's own
      // comment for the confirmed real bug this avoids.
      if (fillInProgress) return;
      let sawNewField = false;
      for (const mutation of mutations) {
        for (const node of mutation.addedNodes) {
          if (node.nodeType !== 1) continue;
          if (node.matches?.("input, select, textarea") || node.querySelector?.("input, select, textarea")) {
            sawNewField = true;
          }
        }
      }
      if (!sawNewField) return;

      clearTimeout(promptTimer);
      promptTimer = setTimeout(() => showNewFieldsPrompt(), 400);
    });
    observer.observe(document.body, { childList: true, subtree: true });
  }

  // Confirmed real, serious (KKR/Greenhouse): only the TOP frame needs to
  // ask, since it's the only one with anything to receive — a non-top
  // frame calling this would just be talking to its own (nonexistent)
  // iframes. Retried a few times with delays rather than sent once: the
  // real race isn't just "iframe finished before top frame loaded" (which
  // this alone would fully fix), it's also possible for an iframe to be
  // inserted into the page slightly LATER than this runs at all, so a
  // single immediate broadcast could still miss it.
  function requestResendFromChildFrames() {
    if (window.self !== window.top) return;
    const ask = () => {
      for (const iframe of document.querySelectorAll("iframe")) {
        try {
          iframe.contentWindow?.postMessage({ source: "dsautoapply-extension", type: "remote-request-resend" }, "*");
        } catch {
          // Cross-origin iframe whose contentWindow rejected the call — nothing to do here.
        }
      }
    };
    ask();
    setTimeout(ask, 1000);
    setTimeout(ask, 3000);
  }

  async function init() {
    console.log("[DsAutoapply] content script loaded on", location.hostname);
    requestResendFromChildFrames();

    // Belt-and-suspenders for the common case (manifest content_scripts.matches
    // already restricts automatic injection to the bundled list) — but also
    // the real gate for a manually "Enable on this site" injection, which by
    // definition targets a hostname NOT in that bundled list. origin is
    // passed so background.js can additionally accept a runtime-granted
    // permission for this exact site, not just the static list.
    const supportCheck = await sendMessage({ type: "IS_SITE_SUPPORTED", hostname: location.hostname, origin: location.origin });
    console.log("[DsAutoapply] site supported?", supportCheck);
    if (!supportCheck?.supported) return;

    // A single check here loses a real race almost every time: the new tab
    // opens (and this script runs) IMMEDIATELY on "Apply with Autofill"
    // click, synchronously, to dodge the popup blocker — but the actual
    // handoff message isn't sent from the Consultant app's tab until AFTER PDF
    // generation, a Firebase Storage upload, and the backend save all
    // finish, which can take several real seconds. Poll for a few seconds
    // instead of checking once, so this tab is still around by the time
    // the handoff actually lands. Cheap to keep polling — background.js's
    // queue is tab-bound, so this can't steal a handoff meant for another
    // tab even if a few polls happen before the right one shows up.
    let handoffResult = null;
    for (let attempt = 0; attempt < 10; attempt++) {
      handoffResult = await sendMessage({ type: "GET_PENDING_HANDOFF", hostname: location.hostname });
      if (handoffResult?.pendingHandoff) break;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    pendingHandoff = handoffResult?.pendingHandoff || null;
    // Confirmed real, serious concern: a tab-bound handoff is deliberately
    // long-lived so it survives a multi-page ATS wizard (this exact iCIMS
    // form navigates across several page loads during one application) —
    // but that same persistence means a candidate picked for one
    // application, then forgotten, could resurface and silently offer
    // their data on a LATER, unrelated visit to the same tab, with no
    // fresh selection ever made for that visit.
    //
    // Confirmed real, serious regression from an earlier, too-aggressive
    // version of this same check: a 1-HOUR cutoff invalidated a candidate
    // still being actively used mid-testing-session — a real application
    // (or a real multi-page debugging/testing pass over one) can easily
    // run longer than an hour of wall-clock time without ever having gone
    // stale, and this silently broke EVERY autofill on the page (nothing
    // downstream of init() ever ran) with no obvious cause from the UI
    // alone. 24 hours still catches a genuinely forgotten/abandoned
    // handoff from a past, unrelated day without ever interfering with an
    // actual same-day session, however long it runs.
    const HANDOFF_MAX_AGE_MS = 24 * 60 * 60 * 1000;
    if (pendingHandoff && Date.now() - (pendingHandoff.receivedAt || 0) > HANDOFF_MAX_AGE_MS) {
      console.log("[DsAutoapply] pending handoff is more than 24 hours old — treating as stale/expired:", pendingHandoff);
      pendingHandoff = null;
    }
    console.log("[DsAutoapply] pending handoff:", pendingHandoff);

    // Every session here is scoped to one specific candidate application — there's
    // no "whoever's logged in" fallback, so without a handoff there's
    // nothing to autofill from at all. The popup's manual candidate picker
    // (see the FILL_FOR_CANDIDATE handler below) covers exactly this case —
    // a job opened without ever going through the Consultant app's Apply
    // button, so no handoff was ever queued for this tab.
    if (!pendingHandoff?.candidateId) {
      console.warn(
        '[DsAutoapply] no pending handoff for this tab — open this page via "Apply" from the Consultant app, or pick a candidate from the extension popup.',
      );
      return;
    }

    await loadCandidateContextAndFill(pendingHandoff.candidateId);
  }

  // Manual triggers from the popup: TRIGGER_FILL re-runs a scan against
  // whatever candidate context is already loaded (or none, if init() never
  // got a handoff); FILL_FOR_CANDIDATE supplies one directly — the popup's
  // fallback for a job opened without ever going through the Consultant
  // app's Apply button, so init() had no handoff to find.
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.type === "TRIGGER_FILL") {
      manualFill(document);
      sendResponse({ ok: true });
    } else if (message?.type === "FILL_FOR_CANDIDATE" && message.candidateId) {
      // jobId/resumeVersionId are optional — when the popup's picker also
      // resolved a specific in-progress Application, this is what lets
      // getResumeFileUrl() use that job's actual optimized resume instead
      // of always falling back to the master resume (see background.js's
      // SET_MANUAL_CANDIDATE_HANDOFF for why this matters).
      pendingHandoff = { candidateId: message.candidateId, jobId: message.jobId, resumeVersionId: message.resumeVersionId };
      loadCandidateContextAndFill(message.candidateId).then(() => sendResponse({ ok: true }));
      return true; // keep the message channel open for the async response
    }
  });

  init();
})();
