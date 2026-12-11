package app

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/guomengnick/job-radar/internal/store"
)

func TestCollectList(t *testing.T) {
	ctx := context.Background()
	d, _, st, clk := setup(t)
	day := clk.t.Add(-72 * time.Hour)
	// Met before: by mail, by an application, by a judgement.
	st.InsertJobIfNew(ctx, store.JobRecord{Key: "104#9aaa1", ATS: alertATS, FirstSeen: day, State: store.JobNotified})
	st.InsertJobIfNew(ctx, applied("9aaa2", "範例精密有限公司", "軟體工程師", day))
	st.SaveAssessment(ctx, store.Assessment{Key: "assess#104#9aaa3", Score: 50, AssessedAt: day})

	cards := []Card{
		{Code: "9aaa1", Title: "後端工程師", Company: "範例甲", Text: "台中市西屯區"},
		{Code: "9aaa2", Title: "軟體工程師", Company: "範例精密有限公司", Text: "台中市南屯區"},
		{Code: "9aaa3", Title: "資料工程師", Company: "範例乙", Text: "台中市北區"},
		{Code: "9bbb1", Title: "資深後端工程師", Company: "範例數位股份有限公司",
			Text: "資深後端工程師\n範例數位股份有限公司\n臺中市西屯區 | 3年以上 | 大學\nC# 與 PostgreSQL 後端 API\n月薪 60,000~90,000元"},
		{Code: "9bbb1", Title: "資深後端工程師", Company: "範例數位股份有限公司", Text: "the same job's logo link"},
		{Code: "9bbb2", Title: "後端工程師", Company: "範例雲端", Text: "台北市信義區 | 5年以上\n年薪 1,500,000~2,000,000元"},
		{Code: "9bbb3", Title: "Backend Engineer", Company: "範例遠端", Text: "台北市中正區\n完全遠端工作\n待遇面議"},
		{Code: "9bbb4", Title: "軟體業務專員", Company: "範例丙", Text: "台中市西區\n月薪 40,000~50,000元"},
	}
	c, err := CollectList(ctx, d, cards)
	if err != nil {
		t.Fatal(err)
	}
	if c.Received != 7 || c.Known != 3 || c.New != 4 || c.Waiting != 0 || len(c.Jobs) != 4 {
		t.Fatalf("collection %+v", c)
	}
	got := map[string]ListedJob{}
	for _, j := range c.Jobs {
		got[j.URL[len("https://www.104.com.tw/job/"):]] = j
	}
	if j := got["9bbb1"]; j.Group != GroupDigest || j.Location != "台中市西屯區" || j.Salary != "月薪 60,000~90,000元" || j.Class != "B" {
		t.Errorf("Taichung job %+v", j)
	}
	if j := got["9bbb3"]; j.Group != GroupDigest || j.Class != "A" {
		t.Errorf("remote job %+v", j)
	}
	if j := got["9bbb2"]; j.Group != GroupElsewhere {
		t.Errorf("Taipei job %+v", j)
	}
	if j := got["9bbb4"]; j.Group != GroupExcluded {
		t.Errorf("業務 job %+v", j)
	}
	if c.Jobs[len(c.Jobs)-1].Group != GroupExcluded || c.Jobs[0].Group != GroupDigest {
		t.Errorf("order %+v", c.Jobs)
	}

	// Kept apart from the mail's jobs: the digest and GET /jobs do not see
	// them, and nothing is pending.
	if p, _ := st.PendingJobs(ctx); len(p) != 0 {
		t.Errorf("pending %+v", p)
	}
	if recs, _ := st.JobsSince(ctx, alertATS, time.Time{}); len(recs) != 1 {
		t.Errorf("mail jobs %+v", recs)
	}
	if recs, _ := st.JobsSince(ctx, listATS, time.Time{}); len(recs) != 4 || recs[0].Key[:9] != "104-list#" {
		t.Errorf("collected %+v", recs)
	}

	// The popup closed before 開啟: the same page a day later lists the
	// four again, as waiting, in the same groups.
	clk.t = clk.t.Add(24 * time.Hour)
	again, err := CollectList(ctx, d, cards)
	if err != nil || again.Received != 7 || again.Known != 3 || again.New != 0 || again.Waiting != 4 || len(again.Jobs) != 4 {
		t.Fatalf("again %+v, %v", again, err)
	}
	for i, j := range again.Jobs {
		if j.URL != c.Jobs[i].URL || j.Group != c.Jobs[i].Group {
			t.Errorf("job %d: %+v, first time %+v", i, j, c.Jobs[i])
		}
	}

	// Two were opened, one passed over; a code never collected and a
	// repeat change nothing.
	n, err := DoneCollected(ctx, d, []string{"9bbb1", "9bbb3", "9bbb4", "9bbb1", "9ccc9", "9aaa1"})
	if err != nil || n != 3 {
		t.Fatalf("done = %d, %v", n, err)
	}
	if recs, _ := st.JobsSince(ctx, listATS, time.Time{}); len(recs) != 4 {
		t.Errorf("collected %+v", recs)
	}
	third, err := CollectList(ctx, d, cards)
	if err != nil || third.Known != 6 || third.Waiting != 1 || len(third.Jobs) != 1 || third.Jobs[0].URL != "https://www.104.com.tw/job/9bbb2" {
		t.Fatalf("third %+v, %v", third, err)
	}
	if n, err := DoneCollected(ctx, d, []string{"9bbb1"}); err != nil || n != 0 {
		t.Errorf("done again = %d, %v", n, err)
	}
}

func TestCollectListRefuses(t *testing.T) {
	d, _, st, _ := setup(t)
	many := make([]Card, MaxCollectCards+1)
	for i := range many {
		many[i] = Card{Code: "9aaa1"}
	}
	for name, codes := range map[string][]string{"none": nil, "bad code": {"9aaa1", "9AAA1"}} {
		if _, err := DoneCollected(context.Background(), d, codes); !errors.Is(err, ErrBadCollection) {
			t.Errorf("done, %s: err = %v", name, err)
		}
	}
	for name, cards := range map[string][]Card{
		"none":     nil,
		"too many": many,
		"bad code": {{Code: "9aaa1"}, {Code: "../x"}},
		"upper":    {{Code: "9AAA1"}},
	} {
		if _, err := CollectList(context.Background(), d, cards); !errors.Is(err, ErrBadCollection) {
			t.Errorf("%s: err = %v", name, err)
		}
	}
	if recs, _ := st.JobsSince(context.Background(), listATS, time.Time{}); len(recs) != 0 {
		t.Errorf("stored %+v", recs)
	}
}

func TestCardJob(t *testing.T) {
	for _, tc := range []struct {
		text, place, pay, section string
	}{
		{"臺中市西屯區 | 3年以上\n月薪 5萬~8萬", "台中市西屯區", "月薪 5萬~8萬", ""},
		{"新北市中和區\n待遇面議（經常性薪資達4萬元或以上）\n可遠端", "新北市中和區", "待遇面議（經常性薪資達4萬元或以上）", "遠端"},
		{"台中市\n年薪 1,000,000元以上", "台中市", "年薪 1,000,000元以上", ""},
		{"海外\n薪資依公司規定", "", "", ""},
	} {
		j := cardJob(Card{Code: "9aaa1", Text: tc.text})
		if j.Location != tc.place || j.Salary != tc.pay || j.Section != tc.section {
			t.Errorf("%q: place %q, pay %q, section %q", tc.text, j.Location, j.Salary, j.Section)
		}
	}
}
