package app

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/guomengnick/job-radar/internal/alert104"
	"github.com/guomengnick/job-radar/internal/store"
)

// listATS is the source of the jobs the extension collected from a 104
// list page the user had open: the full list behind a 配對信's 更多 link
// (pda.104.com.tw/work/mate/list/…) or a search result. They are kept apart
// from the mail's jobs (alertATS) so the digest, which lists every 104 job
// of the day, never sees them: a first collection holds hundreds.
const listATS = "104-list"

// MaxCollectCards is the most jobs one collection takes. A saved search's
// full list held 466 on 2026-12-11.
const MaxCollectCards = 1000

// maxCardText is how much of a card's text is kept: enough for the place,
// the pay and the start of the description.
const maxCardText = 500

// ErrBadCollection means the cards the extension sent cannot be used.
var ErrBadCollection = errors.New("bad collection")

// Card is one job as the extension read it off a list page: the code from
// its /job/ link, the link's text, the company link's text, and the card's
// whole text, from which the place and pay are read here, not in the page.
type Card struct {
	Code    string `json:"code"`
	Title   string `json:"title"`
	Company string `json:"company"`
	Text    string `json:"text"`
}

// Collection says what one list page turned into.
type Collection struct {
	Received int `json:"received"` // distinct jobs on the page
	// Known were handled before: in a 配對信, judged, applied to, or
	// collected and then opened or passed over (DoneCollected).
	Known int `json:"known"`
	// Jobs are the rest, the ones to open, grouped as GET /jobs groups
	// them: New were met for the first time now, Waiting were collected
	// before and not yet opened or passed over.
	New     int         `json:"new"`
	Waiting int         `json:"waiting"`
	Jobs    []ListedJob `json:"jobs"`
}

// CollectList keeps the jobs of a list page that the radar has not handled
// and returns them, judged by the same rules as a 配對信's jobs (place,
// title, pay), for the extension to offer for opening. A collected job is
// waiting until the extension reports it opened or passed over
// (DoneCollected): collecting alone uses nothing up, so a popup closed
// before 開啟 loses nothing and the same page lists the job again. Nothing
// is sent on Telegram and the digest does not list them.
func CollectList(ctx context.Context, d Deps, cards []Card) (Collection, error) {
	var c Collection
	if len(cards) == 0 || len(cards) > MaxCollectCards {
		return c, fmt.Errorf("%w: %d jobs (1 to %d)", ErrBadCollection, len(cards), MaxCollectCards)
	}
	seen := map[string]bool{}
	var fresh []Card
	for _, k := range cards {
		if !jobCode.MatchString(k.Code) {
			return c, fmt.Errorf("%w: job code %q", ErrBadCollection, k.Code)
		}
		if !seen[k.Code] {
			seen[k.Code] = true
			fresh = append(fresh, k)
		}
	}
	c.Received = len(fresh)
	known, err := handledJobs(ctx, d)
	if err != nil {
		return c, err
	}
	now := d.Now()
	for _, k := range fresh {
		if known[k.Code] {
			c.Known++
			continue
		}
		key := alertATS + "#" + k.Code
		if _, ok, err := d.Store.AssessmentOf(ctx, "assess#"+key); err != nil {
			return c, fmt.Errorf("assessment of %s: %w", k.Code, err)
		} else if ok {
			c.Known++
			continue
		}
		// Judged from this card every time, so a waiting job is grouped
		// as a new one is.
		rec := d.alertJob(cardJob(k), now, now)
		group := alertGroup(rec)
		// Kept as seen, never pending: the digest reads only pending jobs.
		rec.Key, rec.ATS, rec.State = listATS+"#"+k.Code, listATS, store.JobSeen
		isNew, err := d.Store.InsertJobIfNew(ctx, rec)
		if err != nil {
			return c, fmt.Errorf("store %s: %w", k.Code, err)
		}
		if isNew {
			c.New++
		} else {
			c.Waiting++
		}
		c.Jobs = append(c.Jobs, ListedJob{
			URL: rec.URL, Title: rec.Title, Company: rec.Board, Location: rec.Location, Salary: rec.Salary,
			Class: rec.Class, Score: rec.Score, Group: group, Reason: reasonText(rec.Reason), Notes: rec.Notes,
		})
	}
	sort.SliceStable(c.Jobs, func(i, j int) bool {
		a, b := c.Jobs[i], c.Jobs[j]
		if groupOrder[a.Group] != groupOrder[b.Group] {
			return groupOrder[a.Group] < groupOrder[b.Group]
		}
		return a.Score > b.Score
	})
	d.Log.Info("list collected", "received", c.Received, "known", c.Known, "new", c.New, "waiting", c.Waiting)
	return c, nil
}

// DoneCollected marks collected jobs as handled: opened and sent for
// judging, or passed over when the user opened the others. Only waiting
// jobs are marked; a code that was never collected changes nothing, so no
// item is written for it. It returns how many were marked.
func DoneCollected(ctx context.Context, d Deps, codes []string) (int, error) {
	if len(codes) == 0 || len(codes) > MaxCollectCards {
		return 0, fmt.Errorf("%w: %d jobs (1 to %d)", ErrBadCollection, len(codes), MaxCollectCards)
	}
	for _, code := range codes {
		if !jobCode.MatchString(code) {
			return 0, fmt.Errorf("%w: job code %q", ErrBadCollection, code)
		}
	}
	recs, err := d.Store.JobsSince(ctx, listATS, time.Time{})
	if err != nil {
		return 0, fmt.Errorf("collected jobs: %w", err)
	}
	waiting := map[string]bool{}
	for _, r := range recs {
		if r.State == store.JobSeen {
			waiting[r.Key] = true
		}
	}
	var keys []string
	for _, code := range codes {
		if k := listATS + "#" + code; waiting[k] {
			keys = append(keys, k)
			delete(waiting, k) // a code sent twice is marked once
		}
	}
	if len(keys) == 0 {
		return 0, nil
	}
	if err := d.Store.MarkNotified(ctx, keys, d.Now()); err != nil {
		return 0, err
	}
	d.Log.Info("collected jobs done", "asked", len(codes), "marked", len(keys))
	return len(keys), nil
}

// handledJobs is every 104 job code the radar has handled: met by mail,
// applied to, or collected and then opened or passed over. A collected job
// still waiting is not in it. There are a few thousand at most, read whole
// from source-index; judgements are looked up one by one.
func handledJobs(ctx context.Context, d Deps) (map[string]bool, error) {
	known := map[string]bool{}
	for _, src := range []string{alertATS, listATS, appliedATS} {
		recs, err := d.Store.JobsSince(ctx, src, time.Time{})
		if err != nil {
			return nil, fmt.Errorf("%s jobs: %w", src, err)
		}
		for _, r := range recs {
			if src == listATS && r.State != store.JobNotified {
				continue
			}
			known[strings.TrimPrefix(r.Key, src+"#")] = true
		}
	}
	return known, nil
}

// cardJob reads a card's text the way the 配對信's parser reads a job: the
// place is the first 縣市 and district, the pay the first line naming one,
// and a card that says 遠端 counts as a remote job, as a job under the
// remote saved search does. The rules then judge it like a mail's job.
func cardJob(k Card) alert104.Job {
	text := truncate(strings.TrimSpace(k.Text), maxCardText)
	j := alert104.Job{
		Code: k.Code, Title: truncate(strings.TrimSpace(k.Title), 100), Company: truncate(strings.TrimSpace(k.Company), 60),
		Location: strings.ReplaceAll(placeRE.FindString(text), "臺", "台"), Description: text,
	}
	for _, line := range strings.Split(text, "\n") {
		if payRE.MatchString(line) {
			j.Salary = truncate(strings.TrimSpace(line), 60)
			break
		}
	}
	if strings.Contains(text, "遠端") {
		j.Section = "遠端"
	}
	return j
}

var (
	placeRE = regexp.MustCompile(`(?:[台臺]北市|新北市|桃園市|[台臺]中市|[台臺]南市|高雄市|基隆市|新竹市|新竹縣|苗栗縣|彰化縣|南投縣|雲林縣|嘉義市|嘉義縣|屏東縣|宜蘭縣|花蓮縣|[台臺]東縣|澎湖縣|金門縣|連江縣)(?:\p{Han}{1,3}?[區鄉鎮市])?`)
	payRE   = regexp.MustCompile(`月薪|年薪|時薪|日薪|論件計酬|待遇面議`)
)
