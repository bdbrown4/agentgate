// Command bakery runs a read-only MCP example or prints its Connect source.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log"
	"net/http"
	"strconv"
	"time"

	connect "github.com/bdbrown4/agentgate/sdks/go"
	"github.com/google/jsonschema-go/jsonschema"
)

type Basket struct {
	Quantity int  `json:"quantity"`
	Sliced   bool `json:"sliced"`
}

type Quote struct {
	TotalCents int    `json:"totalCents"`
	Currency   string `json:"currency"`
	Sliced     bool   `json:"sliced"`
}

func quote(_ context.Context, b Basket) (Quote, error) {
	if b.Quantity < 1 || b.Quantity > 12 {
		return Quote{}, errors.New("expected 1 to 12 loaves")
	}
	return Quote{b.Quantity * 1000, "USD", b.Sliced}, nil
}

func stock(_ context.Context, _ struct{}) (map[string]int, error) {
	return map[string]int{"available": 12}, nil
}

func check(err error) {
	if err != nil {
		log.Fatal(err)
	}
}

func main() {
	emit := flag.Bool("source", false, "print the gateway source and exit")
	flag.Parse()
	port := 8001
	service, err := connect.New("bakery", "AGENTGATE_BAKERY_TOKEN")
	check(err)
	if flag.NArg() > 0 {
		port, err = strconv.Atoi(flag.Arg(0))
		check(err)
	}
	basket, err := jsonschema.For[Basket](nil)
	check(err)
	minimum, maximum := 1.0, 12.0
	basket.Properties["quantity"].Minimum = &minimum
	basket.Properties["quantity"].Maximum = &maximum
	check(connect.AddToolWithInputSchema(service, "quote_cart", "Quote sourdough loaves without reserving stock or taking payment.",
		connect.Policy{Public: true, ReadOnly: true}, basket, quote))
	check(connect.AddTool(service, "check_inventory", "Report the bakery's sample stock.",
		connect.Policy{Scopes: []string{"inventory:read"}, ReadOnly: true}, stock))
	source, err := service.Source(port)
	check(err)
	if *emit {
		fmt.Println(string(source))
		return
	}
	handler, err := service.Handler()
	check(err)
	mux := http.NewServeMux()
	mux.Handle("/mcp", handler)
	server := &http.Server{Addr: fmt.Sprintf("127.0.0.1:%d", port), Handler: mux,
		ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 15 * time.Second, WriteTimeout: 30 * time.Second}
	check(server.ListenAndServe())
}
