package com.example;

import java.util.List;
import java.util.Map;
import static java.lang.Math.max;
import java.util.*;
import Foo;

/** Service docs. */
@Deprecated
@Service
public abstract class Foo extends Base implements Runnable, Serializable {
    public static final int X = 1, Y = 2;
    private String name;
    protected String 变量 = "v";
    private List<String> items;

    public Foo(String name) {
        this.name = name;
        helper();
    }

    /** Run docs. */
    @Override
    public void run() {
        this.helper();
        Bar.staticCall();
        int local = max(1, 2);
        List<String> localItems = new ArrayList<String>();
        Foo<Base> child = new Foo<>(null);
        Runnable r = () -> { int lambdaLocal = 3; };
    }

    private void helper() {}
    protected abstract void abstractMethod();
    static void packageStatic() {}
}

interface Extra extends Runnable, AutoCloseable {
    void extra();
    default int d() { return 1; }
}

record Point(int x, int y) implements Shape {
    public int sum() { return x + y; }
}

enum Color { RED, GREEN }
