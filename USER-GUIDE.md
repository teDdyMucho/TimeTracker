# Timevera — User Guide

**Audience:** Build One / ARKO Joinery office staff who run the admin portal (Chanelle and the directors) and the workers who use the phone app.
**As at:** 17 October 2026 (admin portal after the October updates, mobile app 7.6).

---

## Part A — Admin portal (https://timevera.netlify.app)

### Signing in
Use your admin email and password. If you have set up an authenticator app (Settings → Security), you will also be asked for the 6-digit code from that app.

### Finding your way around
- **Wide tables** (Attendance, Projects, Employees, Reports) have a scrollbar that stays at the **bottom of the window** wherever you are on the page: drag it to reach the columns on the right. You do not need to scroll to the end of the list first. A soft shade on the edge of a table means there are more columns that way. Holding **Shift** while turning the mouse wheel also scrolls sideways.
- **More room for the table:** click **Collapse menu** at the bottom of the left menu to shrink it to icons (hover an icon to see its name); the » button brings the names back. On smaller screens the menu shows icons by itself. Your choice is remembered on that computer.

### Every day: approve attendance
Attendance lists two kinds of record. A **clock session** has a photo, a location and clock-in / clock-out times. Hours **logged by hand** on the phone (the app's *Log hours* screen: for a day the worker could not clock, or time after the automatic 3:06 pm clock-out) have none of those and carry a **by hand** badge. Both need approving before they are paid. When a person both clocked and logged hours by hand on the same day, the by-hand row says *"Also clocked … that day — check it is not the same shift twice"*: if it is the same shift, **Reject** it or delete it (the bin icon, administrators only); if it is extra time, **Approve** it.
1. **Attendance** shows each clock-in with the selfie, address, times and duration. Default view is today; use "All days" or a date range to see more.
2. Check the photo and location, then **Approve** or **Reject**. Only approved attendance is paid. The worker gets a notification either way.
3. Need to add or fix a record? **Add attendance** or the row's **Edit** button (admins only). Supervisors can approve and reject but cannot change times.
4. **Overtime** lists overtime requests. Each one shows who the worker sent it to. Only the approvers (Robbie, Mitch, Chris, Terry — set under Employees) can approve or reject, here or from the push notification on their phone; everyone else can view. Overtime is unpaid until approved: the pay run lists it as "OT awaiting approval" and pays it once approved (click Recalculate on the run after approving). The timesheet shows the approver's name and time.
5. **Download timesheets** (Attendance, above the table, and Reports): any employee or all employees, any period, as Excel, PDF or CSV.
6. **Leave** lists leave requests. Approved leave is sent to Xero with the next payroll push.

### Every fortnight: payroll
1. The morning after a pay period ends, a **draft pay run** is created automatically for each company and you get a "Pay run ready for review" notification (bell at the top right). If there was no approved attendance yet you get a reminder instead; approve it and click **Run now** in Settings → Automatic pay run, or create the run yourself with **+ New pay run**.
2. Open **Payroll** → **View salaries** on the run. Check each person's hours per band, unpaid breaks, allowances and gross. Add **allowances** inline if needed.
3. Approved more attendance after the run was created? Click **Recalculate** on the run.
4. **Mark reviewed**, then **Approve**.
5. **View PDF** or **CSV** if you want a copy (the CSV is your fallback if Xero is ever unavailable).
6. **Push to Xero**. Hours (and approved leave) go to Xero as draft timesheets; Xero works out the pay from each employee's pay template. A box shows the progress ("8 of 13 done"): keep the window open until the result appears. If the connection hiccups it tries again by itself; if it ever stops with a message, press **Push to Xero** again and it carries on from where it was. The run becomes **Exported** and is locked. If the push says the hours no longer match the approved attendance, click **Recalculate** first, check the run, then push again. Pushing again is safe: a draft already in Xero is updated, a timesheet you have already approved or paid in Xero is left alone (it counts as done when the hours agree, and is flagged if they differ), and leave already filed is not filed twice. Someone who is not on that company's Xero payroll stops the push with "Not in … Xero payroll": either add them in Xero with the same name or email, or untick **Paid through Xero payroll** on their profile (directors, people paid another way) and they are skipped. The Xero column on the Payroll list shows the outcome in words under the status: **Synced** (everyone went through, with a summary), **Partly sent** (most went through; the people left out and why), or **Failed** (nothing was sent, and why). Fix what it names and push again.
   Each person's timesheet is split by **project**: every line in Xero says which job the hours belong to, the job you chose for that project on **Xero → Project jobs** (see *Setting things up*). The result box shows the hours per job for each person ("Jobs: Cotham Road, Kew Factory 39.05 h · Tekton Factory 3.5 h"). If someone logged hours on a project that has no job chosen yet, the push stops that person with "No Xero job is chosen for: …" — choose the job on Project jobs, save, and push again; nobody else is held up. The run page warns you about such projects before you push.
   **Reading the timesheets download (Excel / PDF / CSV):** one row per attendance record. A day's break, regular hours and overtime are shared between the day's rows in the order they were worked: the 30-minute break comes off the earliest hours, the first 7.6 paid hours are regular, and what follows is overtime, so a 7:00–3:06 shift followed by 3:06–4:00 shows 7.6 regular on the first row and 0.9 overtime on the second. "OT awaiting approval" is time over 7.6 h whose overtime request has not been approved: it is not paid until it is. Only **approved** (or paid) rows carry a split; a row still awaiting review shows its hours, "not counted" and a blank split, because it is not in the pay run until it is approved. The *Entry* column says whether the row was *Clocked* or logged *By hand*, and *Note* warns of a possible duplicate.
7. **Verify in Xero** on the run page compares our hours per earnings rate with the Xero timesheets, and once Xero has a pay run for the period, our gross with the Xero wages. It checks the totals, not the split by job — the push result shows that.
8. In Xero: approve the timesheets and run payroll as usual.

### Reports
**Reports** has a tab per company (All / Build One / ARKO Joinery) and a **Pay period** picker. It shows labour cost by project (with budget variance), by employee, by business, site vs factory, **Hours by Project** (project, employee, company, regular, overtime, total — no dollar figures), **Approved Overtime** (per pay period, with who approved and when; Terry or Chanelle can run and export it) and the overtime report, with **Excel** and CSV buttons on each table. Hours count against the project worked on; wages always go to the employee's own employer. The **Dashboard** shows this week's hours, labour cost, overtime cost and when payroll is next due.

**Pay rules (fixed):** 30 minutes unpaid break on any day of 5 hours or more; 7.6 hours regular a day; anything over is overtime and stays unpaid until approved. Entities → Pay settings only holds the overtime, weekend and public-holiday multipliers.

### Setting things up
- **Employees:** invite a worker (they get an email with their login), set their hourly rate, flat rate if they have one, which companies they can clock into, their **employer** (the company whose payroll pays them, whatever project they work on), their **supervisor**, whether they **can approve overtime**, and whether they are **paid through Xero payroll** (untick for a director or anyone paid another way, so the Xero push skips them instead of failing). A person with the **Dashboard admin** badge (Chris, Robbie, Terry, Mitch, set by the developer) signs in to this dashboard with their own login and sees everything an admin sees, while staying an employee or supervisor everywhere else (pay runs, reports, the app). **Auto clock-out** has three settings per person: *Standard* (the 3:06 pm rule), *After a number of hours* (Robbie and Chris: 14 — closed that many hours after their real clock-in, marked "auto" on Attendance) and *Never* (Terry — no automatic clock-out at all; a forgotten clock-out stays open until the person or the office closes it). **Automatic unpaid break** is ticked for everyone by default (30 minutes on days of 5 hours or more); untick it for a person (Terry) and nothing is deducted for them in pay runs, reports or the Xero push. Both show as small markers on the Employees list. When you change a rate, pick the date it **applies from**: days worked before that date keep the old rate, and a pay run that spans both prices each day with the rate in force that day. Supervisors can sign in to the portal and see only their own team's attendance, overtime and leave.
- **Xero → Project jobs:** which job in Xero each project's hours go to when a pay run is pushed. There is a section for each company's Xero (ARKO's jobs are its "Location" options, with a *Factory* and an *Off-site* choice for each job; Build One's are its "Job" options), because a person's hours always go to their employer's Xero, whichever company's project they worked on. For each project choose the job for **workshop hours** and the job for **site hours** — they can be the same — or **No job** for projects you do not track in Xero. The page fills in a suggestion wherever the names match (marked "Suggested"): check each one, change any that are wrong, then **Save**. Nothing is used until it is saved. Projects with recent hours and no job are flagged, and the pay run page warns you before a push. A job missing from the list? Add it to that tracking category in Xero, then reload the page. When a worker adds a project from the app, choose its job here before the next push.
- **Projects:** create projects, set a labour **budget** and dates with Edit, and give each one its **site address** (the app uses it to spot duplicates). The list shows actual hours and cost against budget. Workers can also add a project from the app when a job is not listed yet; it appears here marked **"Added from the app by …"** and the office gets a notification, so check the name and address and tidy it up with Edit (or Archive it and move the hours if it was a duplicate after all). Two active projects in the same company cannot have the same name: adding one, renaming one or restoring an archived one is refused, from the app and from here, and you are told which project it clashes with. Capital letters, spaces and punctuation do not make a name different ("Cotham Rd." is "cotham rd"), but numbers keep their separators ("1/2 Smith St" is not "12 Smith St").
- **Entities → Pay settings:** ordinary hours per day, overtime tiers, Saturday / Sunday / public-holiday rates, the **unpaid meal break** (default 30 minutes when a day is longer than 5 hours) and the **"overtime must be approved"** switch (off by default: overtime is paid from hours; on: only approved overtime is paid at overtime rates).
- **Public Holidays:** Victorian holidays are loaded to the end of 2027. Add or remove dates as needed (the AFL Grand Final Friday is added once Victoria announces it).
- **Settings:** pay cycle, automatic pay run, **Notifications** (tick or untick each notification the system sends: morning and afternoon reminders, the 5 pm "no hours logged" reminder and its office summary, auto clock-out notices, messages, leave and overtime requests and their confirmations, "a worker added a project from the app", payroll alerts; the two 5 pm ones are off), labour-cost alert threshold and default project budget, security (2FA).

### Two-factor authentication
Settings → Security → **Set up**: scan the QR code with Google Authenticator, Microsoft Authenticator or 1Password, enter the code, done. Tick "Require an authenticator app for every admin" to make it mandatory; admins without one are sent to Settings to set it up on their next sign-in.

---

## Part B — Worker app (Timevera on iPhone / Android)

### Getting the app
iPhone: ask the office for the App Store link. Android: open https://timevera.netlify.app/install on the phone and tap the Android download, then open the file and allow installation.

### Clocking in
1. Tap **Clock In**.
2. Take your selfie. Your location and the time are recorded automatically.
3. Pick the company (if you work for both), the project (there is a search box when the list is long) and **On Site** or **Factory / Workshop**. If the job is not in the list, tap **Can't find your project? Add it**: type the name and, if you know it, the site address. Projects that look the same are shown first; tap **Use this** if it is the same job, otherwise add yours. The office is told and can tidy it up later.
4. Tap **Confirm Clock In**. You will see "Clocked in — You're on the clock for …".

### During the day
- **Switch Project** if you move to another job; your hours so far go to the first project. A missing job can be added there too (and from the Log Hours project picker).
- **Working overtime?** Switch **Overtime today?** on, give the reason, pick who should approve it (Robbie, Mitch, Chris or Terry) and tap **Send request now**. They get a notification with Approve / Reject. While your request is in, you will not be clocked out automatically at 3:06 pm.
- Reminders on work days: 6:50 and 7:10 in the morning if you have not clocked in, and 2:55 pm to clock out (you can turn these off in Settings, and the office can turn each one off for everyone in the dashboard). No reminders on Saturdays or Sundays.
- **3:06 pm rule:** anyone still clocked in at 3:06 pm with no overtime request is clocked out automatically at 3:06 pm. Your clock-in time stays as it was: if you switched to a project at 11:29, that row is 11:29 – 3:06 pm.

### Clocking out
Tap **Clock Out**. If you worked overtime and have not sent a request yet, switch **Overtime today?** on, give the reason and pick the approver first; the request goes with your clock-out. You will see "Timesheet submitted — … logged". Your hours are paid once the office approves them; overtime is paid once your approver approves it (My Timesheets shows who approved it and when).

### No signal?
You can still clock in and out. The app saves it on your phone and shows a yellow "saved on this phone" banner; it sends everything to the office automatically when you are back online (or tap **Sync now**). Switching projects needs a connection, so clock out and in again instead. The project list you see with no signal is the one saved from your last connection, so open the app once with signal before your first day on a new site.

- "Already clocked in" when you try to clock in with no signal: the phone still has your earlier shift open. Clock out on the Home screen first.
- A red "could not be sent" card means the office did not receive that clock-in or clock-out. Tell the office the times so they can add them, then tap **Dismiss**.

### Other things
- **Request Leave** on the home screen.
- **Messages** to chat with the office, and **Notifications** for approvals and reminders.
- **My Timesheets** (View all) shows your history with photos.
- **Settings:** profile photo, reminders on/off, Face ID / fingerprint lock, change password.

### If something goes wrong
- "Automatically clocked out": you were still clocked in at 3:06 pm (or overnight) without an overtime request, so you were clocked out at 3:06 pm. Your clock-in is unchanged. Tell the office if you really worked longer; they can correct it.
- **Approvers (Robbie, Mitch, Chris, Terry):** Home shows "overtime requests to approve"; tap it, or use the Approve / Reject buttons on the notification itself.
- Forgot your password: use "Forgot password?" on the sign-in screen, or ask the office to reset it.
