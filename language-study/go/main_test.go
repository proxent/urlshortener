package main

import "testing"

func TestLocation(t *testing.T) {
 if got:=encodeLocation("https://example.com/한글?space=a b&keep=%20");got!="https://example.com/%ED%95%9C%EA%B8%80?space=a%20b&keep=%20"{t.Fatal(got)}
 if !validURL("https://example.com/a")||validURL("mailto:someone@example.com"){t.Fatal("URL contract")}
}
func TestDirtyEviction(t *testing.T){c:=newCache(1,3);a:=c.put("a","https://example.com/a");c.count(a);c.put("b","https://example.com/b");a2:=c.put("a","https://example.com/a");c.count(a2);ds,n:=c.take(3);if n!=2||len(ds)!=1||ds[0].code!="a"||ds[0].count!=2{t.Fatalf("unexpected batch: %#v %d",ds,n)}}
